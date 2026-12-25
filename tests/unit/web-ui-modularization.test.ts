import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';
import { renderBackendsClientScript, renderBackendsViewMarkup } from '../../dispatcher/web/ui/views/backends.js';
import { renderMcpClientScript, renderMcpViewMarkup } from '../../dispatcher/web/ui/views/mcp.js';
import { renderProjectsClientScript, renderProjectsViewMarkup } from '../../dispatcher/web/ui/views/projects.js';
import { renderRolesClientScript, renderRolesViewMarkup } from '../../dispatcher/web/ui/views/roles.js';
import { renderStorageClientScript, renderStorageViewMarkup } from '../../dispatcher/web/ui/views/storage.js';
import { renderWorkersClientScript, renderWorkersViewMarkup } from '../../dispatcher/web/ui/views/workers.js';

describe('dispatcher/web/ui modular views (Batch 1)', () => {
  it('exposes valid markup and client scripts for all extracted Batch 1 views', () => {
    const cases: Array<{
      name: string;
      markup: string;
      script: string;
      expectedId: string;
      expectedFn: string;
    }> = [
      {
        name: 'projects',
        markup: renderProjectsViewMarkup(),
        script: renderProjectsClientScript(),
        expectedId: 'id="projectsView"',
        expectedFn: 'async function fetchProjects()',
      },
      {
        name: 'roles',
        markup: renderRolesViewMarkup(),
        script: renderRolesClientScript(),
        expectedId: 'id="rolesView"',
        expectedFn: 'function renderRoleEditor()',
      },
      {
        name: 'mcp',
        markup: renderMcpViewMarkup(),
        script: renderMcpClientScript(),
        expectedId: 'id="mcpView"',
        expectedFn: 'async function fetchMcpServers()',
      },
      {
        name: 'workers',
        markup: renderWorkersViewMarkup(),
        script: renderWorkersClientScript(),
        expectedId: 'id="workersView"',
        expectedFn: 'function renderWorkerEditor()',
      },
      {
        name: 'backends',
        markup: renderBackendsViewMarkup(),
        script: renderBackendsClientScript(),
        expectedId: 'id="backendsView"',
        expectedFn: 'function renderBindingsEditor()',
      },
      {
        name: 'storage',
        markup: renderStorageViewMarkup(),
        script: renderStorageClientScript(),
        expectedId: 'id="storageView"',
        expectedFn: 'async function fetchStorage()',
      },
    ];

    for (const c of cases) {
      assert.ok(c.markup.includes(c.expectedId), `${c.name} markup must contain ${c.expectedId}`);
      assert.ok(c.script.includes(c.expectedFn), `${c.name} script must contain ${c.expectedFn}`);
    }
  });

  it('renders complete Dashboard HTML with syntactically valid inline JavaScript', () => {
    const html = renderDashboardHtml();
    assert.ok(html.startsWith('<!DOCTYPE html>'));

    for (const viewId of [
      'id="tasksView"',
      'id="projectsView"',
      'id="nodesView"',
      'id="rolesView"',
      'id="mcpView"',
      'id="workersView"',
      'id="backendsView"',
      'id="storageView"',
      'id="metricsView"',
      'id="incidentsView"',
      'id="agentsView"',
      'id="workflowsView"',
      'id="sessionsView"',
    ]) {
      assert.ok(html.includes(viewId), `Dashboard HTML must contain ${viewId}`);
    }

    const scriptMatches = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g));
    assert.ok(scriptMatches.length >= 2, 'Dashboard HTML must contain theme-init and main inline scripts');
    for (const [idx, match] of scriptMatches.entries()) {
      const code = match[1] ?? '';
      assert.doesNotThrow(
        () => new vm.Script(code, { filename: `dashboard-inline-${idx}.js` }),
        `Inline script #${idx} must parse cleanly with zero JS syntax errors`,
      );
    }
  });
});
