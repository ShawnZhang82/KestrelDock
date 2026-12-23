import assert from 'node:assert/strict';
import test from 'node:test';
import { compactTaskView } from '../../dispatcher/core/mcp-server.js';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';
import { renderSharedClientHelpers } from '../../dispatcher/web/ui/shared-client.js';
import { renderWorkflowsClientScript } from '../../dispatcher/web/ui/views/workflows.js';

class FakeText {
  constructor(public textContent: string) {}
}

class FakeElement {
  public className = '';
  public value = '';
  public checked = false;
  public disabled = false;
  public selected = false;
  public style: Record<string, string> = {};
  public children: Array<FakeElement | FakeText> = [];
  public attributes = new Map<string, string>();
  private ownText = '';

  constructor(public tagName: string) {}

  public set textContent(value: string) {
    this.ownText = value;
    this.children = [];
  }

  public get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join('');
  }

  public appendChild<T extends FakeElement | FakeText>(child: T): T {
    this.children.push(child);
    return child;
  }

  public replaceChildren(...children: Array<FakeElement | FakeText>): void {
    this.children = children;
    this.ownText = '';
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public addEventListener(): void {}
}

function createFakeDocument() {
  const byId = new Map<string, FakeElement>();
  return {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_namespace: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeText(String(text)),
    getElementById: (id: string) => {
      if (!byId.has(id)) byId.set(id, new FakeElement('div'));
      return byId.get(id)!;
    },
  };
}

function findElements(root: FakeElement, predicate: (element: FakeElement) => boolean): FakeElement[] {
  const found: FakeElement[] = [];
  const visit = (node: FakeElement | FakeText) => {
    if (!(node instanceof FakeElement)) return;
    if (predicate(node)) found.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return found;
}


test('P27.6 compact MCP retains fulfillment and selected worker without full diagnostics', () => {
  const compact = compactTaskView({
    run_id: 'run_test', role: 'office/slide_designer', status: 'succeeded',
    fulfillment: 'partial', execution_mode: 'degraded', degradation_reason: 'backend offline',
    fallback_plan_id: 'office.template_ooxml@1.0.0', summary: 'Template ready', result: {},
    audit: {
      resolvedWorkerRef: 'builtin:generic_agent', resolvedWorkerId: null,
      workerSelectionReason: 'role_default', baseModelId: 'secret-model-catalog-entry',
    },
    candidates: [{ nodeId: 'large-diagnostic-payload' }],
  });
  assert.equal(compact['fulfillment'], 'partial');
  assert.equal(compact['execution_mode'], 'degraded');
  assert.equal(compact['fallback_plan_id'], 'office.template_ooxml@1.0.0');
  assert.deepEqual(compact['worker'], {
    workerRef: 'builtin:generic_agent', workerId: null, selectionReason: 'role_default',
  });
  assert.equal(compact['audit'], undefined);
  assert.equal(compact['candidates'], undefined);
});

test('P27.6 compact MCP keeps legacy worker metadata absent', () => {
  const compact = compactTaskView({
    run_id: 'run_legacy', role: 'general/tool_runner', status: 'succeeded',
    fulfillment: 'complete', execution_mode: 'primary', degradation_reason: null,
    fallback_plan_id: null, summary: 'done', result: {}, audit: null,
  });
  assert.equal(compact['fulfillment'], 'complete');
  assert.equal(compact['worker'], undefined);
  assert.equal(compact['fallback_plan_id'], null);
});

test('P27.6 Workflow renderer consumes persisted stage records and shows pair and fulfillment', () => {
  const document = createFakeDocument();
  const view = new Function('document', 'state', 't', 'tMap', `
    ${renderSharedClientHelpers()}
    ${renderWorkflowsClientScript()}
    return { wfState, renderWorkflowsView };
  `)(document, { lang: 'en', agentsCatalog: [] }, (key: string) => key, (_map: string, value: string) => value) as {
    wfState: Record<string, unknown>;
    renderWorkflowsView: () => void;
  };
  view.wfState.subTab = 'runs';
  view.wfState.selectedRunId = 'wf_run_p27';
  view.wfState.selectedRun = {
    runId: 'wf_run_p27', workflowId: 'p27.ui', workflowVersion: '1.0.0',
    status: 'succeeded', createdAt: '2026-12-23T00:00:00.000Z',
    snapshot: {
      definition: { nodes: [{ id: 'step_extract', dependsOn: [] }], edges: [] },
      placementSnapshot: { stageAssignments: [{
        nodeId: 'step_extract', assignedNodeId: 'mac-m5', assignedWorkerRef: 'builtin:tool_worker',
      }] },
    },
    stages: {
      step_extract: {
        nodeId: 'step_extract', status: 'succeeded', assignedNodeId: 'mac-m5',
        output: { fulfillment: 'partial' },
      },
    },
  };
  view.renderWorkflowsView();
  const body = document.getElementById('workflowsBody');
  const cards = findElements(body, (element) => element.className.includes('wf-stage-card'));
  assert.equal(cards.length, 1);
  assert.match(cards[0]!.textContent, /step_extract @ mac-m5 · builtin:tool_worker/);
  assert.match(cards[0]!.textContent, /partial/);
});

test('P27.6 task renderer bounds candidates and adds badges only for degraded fulfillment', () => {
  const document = createFakeDocument();
  const html = renderDashboardHtml();
  const start = html.indexOf('    function renderTaskList() {');
  const end = html.indexOf('\n    async function fetchAll()', start);
  assert.ok(start >= 0 && end > start);
  const state = {
    lang: 'en', tasks: [], selectedRunId: null, selectedDetail: null,
    activeTab: 'overview', diffPreview: null, workerLogText: '', artifactText: '', activeArtifact: null,
  };
  const renderers = new Function('document', 'state', 't', 'tMap', `
    function statusClass(status) {
      if (status === 'succeeded') return 'ok';
      if (status === 'failed' || status === 'timed_out' || status === 'cancelled') return 'err';
      return '';
    }
    function el(tag, attrs = {}, text = '') {
      const node = document.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) {
        if (key === 'class') node.className = value;
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, String(value));
      }
      if (text) node.textContent = String(text);
      return node;
    }
    ${html.slice(start, end)}
    return { renderTaskList, renderDetail };
  `)(document, state, (key: string) => key, (_map: string, value: string) => value) as {
    renderTaskList: () => void;
    renderDetail: () => void;
  };
  state.tasks = [
    { run_id: 'run_partial', role: 'writer', status: 'succeeded', fulfillment: 'partial', summary: 'context' },
    { run_id: 'run_complete', role: 'writer', status: 'succeeded', fulfillment: 'complete', summary: 'done' },
    { run_id: 'run_legacy', role: 'writer', status: 'succeeded', summary: 'legacy' },
  ] as never[];
  renderers.renderTaskList();
  const taskList = document.getElementById('taskList');
  assert.equal(findElements(taskList, (element) => element.className === 'badge warn' && element.textContent === 'partial').length, 1);
  assert.equal(findElements(taskList, (element) => element.className.includes('task-item')).length, 3);

  const candidates = Array.from({ length: 6 }, (_, index) => ({
    nodeId: index === 0 ? '<script>alert(1)</script>' : `node-${index}`,
    eligible: index === 1,
    reasonCodes: ['test_reason'],
    selectedWorker: { workerRef: 'builtin:tool_worker' },
    evidenceState: 'fresh',
  }));
  candidates[5]!.nodeId = 'node-overflow';
  state.selectedDetail = {
    task: {
      run_id: 'run_partial', role: 'writer', status: 'succeeded', fulfillment: 'partial',
      execution_mode: 'degraded', degradation_reason: 'backend offline',
      fallback_plan_id: 'writer.context@1.0.0', summary: 'context', result: {},
      audit: { resolvedWorkerRef: 'builtin:generic_agent', workerSelectionReason: 'role_default' },
    },
    events: [{ eventType: 'route_worker_selected', payload: {
      workerRef: 'builtin:generic_agent', selectionReason: 'role_default', candidates,
    } }],
  } as never;
  renderers.renderDetail();
  const body = document.getElementById('detailBody');
  assert.equal(findElements(body, (element) => element.className === 'route-candidate').length, 5);
  assert.equal(body.textContent.includes('node-overflow'), false);
  assert.equal(body.textContent.includes('<script>alert(1)</script>'), true);
  assert.equal(findElements(body, (element) => element.tagName === 'script').length, 0);
  assert.match(body.textContent, /builtin:generic_agent · role_default/);
});
