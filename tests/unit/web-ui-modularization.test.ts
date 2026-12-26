import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { renderDashboardHtml } from '../../dispatcher/web/ui.js';
import { renderBaseStyles } from '../../dispatcher/web/ui/base-styles.js';
import { renderI18nDictionaryScript } from '../../dispatcher/web/ui/i18n.js';
import { renderAgentsClientScript, renderAgentsViewMarkup } from '../../dispatcher/web/ui/views/agents.js';
import { renderBackendsClientScript, renderBackendsViewMarkup } from '../../dispatcher/web/ui/views/backends.js';
import { renderIncidentsClientScript, renderIncidentsViewMarkup } from '../../dispatcher/web/ui/views/incidents.js';
import { renderMcpClientScript, renderMcpViewMarkup } from '../../dispatcher/web/ui/views/mcp.js';
import { renderMetricsClientScript, renderMetricsViewMarkup } from '../../dispatcher/web/ui/views/metrics.js';
import { renderNodesClientScript, renderNodesViewMarkup } from '../../dispatcher/web/ui/views/nodes.js';
import { renderProjectsClientScript, renderProjectsViewMarkup } from '../../dispatcher/web/ui/views/projects.js';
import { renderRolesClientScript, renderRolesViewMarkup } from '../../dispatcher/web/ui/views/roles.js';
import { renderCommandCenterClientScript, renderCommandCenterViewMarkup } from '../../dispatcher/web/ui/views/command-center.js';
import { renderSchedulesClientScript, renderSchedulesViewMarkup } from '../../dispatcher/web/ui/views/schedules.js';
import { renderSessionsClientScript } from '../../dispatcher/web/ui/views/sessions.js';
import { renderStorageClientScript, renderStorageViewMarkup } from '../../dispatcher/web/ui/views/storage.js';
import { renderTasksClientScript, renderTasksViewMarkup } from '../../dispatcher/web/ui/views/tasks.js';
import { renderWorkersClientScript, renderWorkersViewMarkup } from '../../dispatcher/web/ui/views/workers.js';

describe('dispatcher/web/ui modular shell, views, styles, and i18n (Batch 1-3)', () => {
  it('exposes balanced <main> markup and client scripts for all 11 extracted views', () => {
    const cases: Array<{
      name: string;
      markup: string;
      script: string;
      expectedId: string;
      expectedFn: string;
    }> = [
      {
        name: 'tasks',
        markup: renderTasksViewMarkup(),
        script: renderTasksClientScript(),
        expectedId: 'id="tasksView"',
        expectedFn: 'function renderTaskList()',
      },
      {
        name: 'projects',
        markup: renderProjectsViewMarkup(),
        script: renderProjectsClientScript(),
        expectedId: 'id="projectsView"',
        expectedFn: 'async function fetchProjects()',
      },
      {
        name: 'nodes',
        markup: renderNodesViewMarkup(),
        script: renderNodesClientScript(),
        expectedId: 'id="nodesView"',
        expectedFn: 'function renderNodesDetail()',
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
      {
        name: 'metrics',
        markup: renderMetricsViewMarkup(),
        script: renderMetricsClientScript(),
        expectedId: 'id="metricsView"',
        expectedFn: 'async function fetchMetrics()',
      },
      {
        name: 'incidents',
        markup: renderIncidentsViewMarkup(),
        script: renderIncidentsClientScript(),
        expectedId: 'id="incidentsView"',
        expectedFn: 'async function fetchIncidents(reset)',
      },
      {
        name: 'agents',
        markup: renderAgentsViewMarkup(),
        script: renderAgentsClientScript(),
        expectedId: 'id="agentsView"',
        expectedFn: 'function renderAgentsView()',
      },
      {
        name: 'schedules',
        markup: renderSchedulesViewMarkup(),
        script: renderSchedulesClientScript(),
        expectedId: 'id="schedulesView"',
        expectedFn: 'function renderSchedulesView()',
      },
      {
        name: 'command',
        markup: renderCommandCenterViewMarkup(),
        script: renderCommandCenterClientScript(),
        expectedId: 'id="commandView"',
        expectedFn: 'function renderCommandCenterView()',
      },
    ];

    for (const c of cases) {
      const trimmed = c.markup.trim();
      assert.ok(trimmed.startsWith('<main '), `${c.name} markup must start with <main>`);
      assert.ok(trimmed.endsWith('</main>'), `${c.name} markup must end with </main>`);
      assert.ok(trimmed.includes(c.expectedId), `${c.name} markup must contain ${c.expectedId}`);
      assert.ok(c.script.includes(c.expectedFn), `${c.name} script must contain ${c.expectedFn}`);
    }
  });

  it('exports valid base styles and bilingual I18N dictionary script', () => {
    const css = renderBaseStyles();
    assert.ok(css.includes(':root {'));
    assert.ok(css.includes('--rail-bg:'));

    const i18nJs = renderI18nDictionaryScript();
    const sandbox: Record<string, unknown> = {};
    assert.doesNotThrow(() => new vm.Script(`${i18nJs}\nthis.__I18N = I18N;`).runInNewContext(sandbox));
    const dict = sandbox['__I18N'] as { en?: Record<string, unknown>; zh?: Record<string, unknown> };
    assert.ok(dict && dict.en && dict.zh, 'I18N must define both en and zh dictionaries');
    assert.ok(Object.keys(dict.en).length > 100);
    assert.ok(Object.keys(dict.zh).length > 100);
  });

  it('provides explicit cleanup and permanent session deletion contracts', () => {
    const script = renderSessionsClientScript();
    for (const marker of [
      'sessionCleanupDeleteBtn',
      'sessionPermanentDeleteBtn',
      '/deletion-preview?mode=',
      "mode === 'cleanup'",
      "mode === 'all'",
      '?mode=',
      "method: 'DELETE'",
      'quarantineJobId',
      'quarantinedFileCount',
      'database records cannot be restored',
    ]) {
      assert.ok(script.includes(marker), `Sessions client must contain ${marker}`);
    }
    const permanent = script.slice(script.indexOf('sessionPermanentDeleteBtn'));
    assert.ok(!permanent.includes('Task audit history is preserved'));
    assert.doesNotThrow(() => new vm.Script(script));
  });

  it('renders complete Dashboard HTML with balanced <main> tags and syntactically valid inline JavaScript', () => {
    const html = renderDashboardHtml();
    assert.ok(html.startsWith('<!DOCTYPE html>'));

    const openMainCount = (html.match(/<main\b/g) ?? []).length;
    const closeMainCount = (html.match(/<\/main>/g) ?? []).length;
    assert.equal(openMainCount, closeMainCount, 'Dashboard HTML must have balanced <main> / </main> tags');
    assert.equal(openMainCount, 15, 'Dashboard HTML must render all 15 view containers');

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
      'id="schedulesView"',
      'id="commandView"',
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
