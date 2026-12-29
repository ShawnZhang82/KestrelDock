import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const ADOPTED_FILES = [
  'web/src/features/work/TaskDetailModal.tsx',
  'web/src/features/work/SessionDetailPanel.tsx',
  'web/src/features/agents/ops/AgentRunDetailModal.tsx',
  'web/src/features/agents/ops/AgentRouteSection.tsx',
  'web/src/features/agents/ops/AgentCatalogSection.tsx',
  'web/src/features/agents/ops/AgentQualitySection.tsx',
  'web/src/features/agents/MemoryPanel.tsx',
  'web/src/features/workflows/WorkflowRunDetailModal.tsx',
  'web/src/features/workflows/WorkflowFleetPanel.tsx',
  'web/src/features/workflows/WorkflowTemplatesPanel.tsx',
  'web/src/features/workflows/WorkflowStudio.tsx',
  'web/src/features/fleet/ops/UpgradeSyncSection.tsx',
  'web/src/features/fleet/ops/StorageSection.tsx',
  'web/src/features/fleet/ops/MetricsSection.tsx',
  'web/src/features/fleet/ops/IncidentsSection.tsx',
  'web/src/features/fleet/ops/CapabilityMatchCard.tsx',
  'web/src/features/artifacts/ArtifactPreviewDrawer.tsx',
  'web/src/components/ArenaRunDetailModal.tsx',
];

test('JsonViewer template component uses tree + highlighted code views without innerHTML or hard truncation', () => {
  const src = read('web/src/components/JsonViewer.tsx');
  assert.ok(src.includes("highlightCode(norm.formatted, 'json')"));
  assert.ok(src.includes('collectExpandablePaths'));
  assert.ok(src.includes('flattenJsonTree'));
  assert.ok(src.includes('data-json-viewer='));
  assert.ok(src.includes('data-json-copy'));
  assert.ok(src.includes("'tree'") && src.includes("'code'"));
  assert.ok(!src.includes('dangerouslySetInnerHTML'));
  assert.ok(!src.includes('innerHTML'));
  // Code view must render full formatted JSON tokens, never truncated with slice(0, N)
  assert.ok(!src.includes('norm.formatted.slice('));
  assert.ok(src.includes('const [wrapLines, setWrapLines] = useState(true);'), 'code view must default to wrap');
  assert.ok(src.includes('kdk-json-longtext'), 'long text values must render readable text blocks');
});

test('All targeted read-only JSON boxes use JsonViewer/JsonTextViewer and have no raw JSON <pre> blocks', () => {
  for (const file of ADOPTED_FILES) {
    const src = read(file);
    assert.ok(src.includes('JsonViewer'), `${file} must use unified JsonViewer`);
    assert.ok(!src.includes('function JsonPre'), `${file} must not keep local JsonPre helper`);
    assert.ok(!src.includes('function JsonBlock'), `${file} must not keep local JsonBlock helper`);
    const preBlocks = src.match(/<pre\b[\s\S]*?<\/pre>/g) ?? [];
    for (const block of preBlocks) {
      assert.ok(!block.includes('JSON.stringify'), `${file} has a raw JSON.stringify <pre> block: ${block.slice(0, 100)}`);
      assert.ok(!block.includes('validationRaw'), `${file} renders validationRaw in a raw <pre> block`);
    }
  }
  const fleetSrc = read('web/src/features/workflows/WorkflowFleetPanel.tsx');
  assert.ok(!fleetSrc.includes('JSON.stringify(res, null, 2).slice'), 'WorkflowFleetPanel must not pre-truncate result state');
});

test('Unified JSON viewer styles and security test allowlist entries exist', () => {
  const css = read('web/src/styles/shell.css');
  for (const cls of ['.kdk-json-card', '.kdk-json-head', '.kdk-json-tree', '.kdk-json-key', '.kdk-json-code']) {
    assert.ok(css.includes(cls), `shell.css missing ${cls}`);
  }
  assert.ok(css.includes('var(--border-default)'));
  const treeCss = css.match(/\.kdk-json-tree \{[^}]*\}/)?.[0] ?? '';
  assert.ok(treeCss.includes('overflow-x: hidden'), '.kdk-json-tree must not allow horizontal scrolling');
  const codeCss = css.match(/\.kdk-json-code \{[^}]*\}/)?.[0] ?? '';
  assert.ok(codeCss.includes('white-space: pre-wrap'), '.kdk-json-code must default to wrapping');
  const ltCss = css.match(/\.kdk-json-longtext \{[^}]*\}/)?.[0] ?? '';
  assert.ok(ltCss.includes('white-space: pre-wrap'), '.kdk-json-longtext must wrap lines');

  const runner = read('scripts/run-tests.mjs');
  assert.ok(runner.includes("'unit/json-view-model.test.js'"), 'json-view-model.test.js must be in SECURITY_TEST_FILES');
  assert.ok(runner.includes("'unit/json-viewer-adoption.test.js'"), 'json-viewer-adoption.test.js must be in SECURITY_TEST_FILES');
});
