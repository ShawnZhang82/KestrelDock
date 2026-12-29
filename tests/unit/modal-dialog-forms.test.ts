import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

test('reusable ModalDialog component exists with sticky header/footer, scrollable body and topmost-only Escape handling', () => {
  const compPath = 'web/src/components/ModalDialog.tsx';
  assert.equal(fs.existsSync(path.join(root, compPath)), true, 'ModalDialog.tsx must exist');
  const comp = read(compPath);
  assert.ok(comp.includes('export function ModalDialog'));
  assert.ok(comp.includes('kdk-modal-dialog-head'));
  assert.ok(comp.includes('kdk-modal-dialog-body'));
  assert.ok(comp.includes('kdk-modal-dialog-foot'));
  assert.ok(comp.includes('Escape'));
  assert.ok(comp.includes('onClose'));
  assert.ok(comp.includes('size'));
});

test('ModalDialog CSS uses flex column card with non-growing page and internal vertical scroll (no horizontal overflow)', () => {
  const css = read('web/src/styles/shell.css');
  assert.match(css, /\.kdk-modal-card\.kdk-modal-dialog\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*overflow:\s*hidden/);
  assert.match(css, /\.kdk-modal-dialog-body\s*\{[^}]*overflow-y:\s*auto[^}]*overflow-x:\s*hidden/);
  assert.match(css, /\.kdk-modal-card\.kdk-modal-dialog-xl\s*\{[^}]*min\(1080px/);
  assert.match(css, /\.kdk-modal-card\.kdk-modal-dialog-sm\s*\{[^}]*min\(480px/);
  const baseBlock = /\.kdk-modal-card\.kdk-modal-dialog\s*\{([^}]+)\}/.exec(css);
  assert.ok(baseBlock && !/(?<!max-)inline-size\s*:/.test(baseBlock[1]!), 'base rule must not override size class inline-size');
});

test('Assistant and Subagent editors render AgentConfigForm inside ModalDialog rather than inline above lists', () => {
  for (const rel of ['web/src/features/agents/AssistantsPanel.tsx', 'web/src/features/agents/SubagentsPanel.tsx']) {
    const src = read(rel);
    assert.ok(src.includes('ModalDialog'), `${rel} must import/use ModalDialog`);
    assert.equal(/\{editing\s*&&\s*\(\s*<AgentConfigForm/.test(src), false, `${rel} still renders inline AgentConfigForm`);
    assert.ok(src.includes('<ModalDialog'));
    assert.ok(src.includes('embedded'));
  }
});

test('Role blueprint, group, team and schedule editors render inside ModalDialog instead of inline cards', () => {
  const roleSrc = read('web/src/features/agents/RolesPanel.tsx');
  assert.ok(roleSrc.includes('ModalDialog'));
  assert.equal(roleSrc.includes('inline-card field-stack" data-role-form'), false);
  assert.ok(roleSrc.includes('data-role-form="1"'));

  const teamSrc = read('web/src/features/agents/TeamsPanel.tsx');
  assert.ok(teamSrc.includes('ModalDialog'));
  assert.equal(teamSrc.includes('inline-card field-stack" data-team-form'), false);
  assert.ok(teamSrc.includes('data-team-form="1"'));

  const schedSrc = read('web/src/features/agents/SchedulesPanel.tsx');
  assert.ok(schedSrc.includes('ModalDialog'));
  assert.equal(schedSrc.includes('inline-card field-stack" data-schedule-form'), false);
  assert.ok(schedSrc.includes('data-schedule-form="1"'));
});

test('Schedule detail and Project detail also use ModalDialog instead of inline page-expanding cards', () => {
  const sched = read('web/src/features/agents/SchedulesPanel.tsx');
  assert.equal(sched.includes('inline-card field-stack" data-schedule-detail'), false);
  assert.ok(sched.includes('data-schedule-detail='));

  const proj = read('web/src/features/work/ProjectsPanel.tsx');
  assert.ok(proj.includes('ModalDialog'));
  assert.equal(proj.includes('<div class="inline-card" data-project-detail-panel'), false);
  assert.ok(proj.includes('data-project-detail-panel'));
});

test('ProjectsPanel only opens the project detail modal on explicit project click, never auto-selects first project', () => {
  const proj = read('web/src/features/work/ProjectsPanel.tsx');
  assert.equal(proj.includes('selectProject(visible[0]'), false, 'ProjectsPanel must not auto-select the first project');
  assert.equal(/useEffect\(\(\)\s*=>\s*\{\s*(?:void\s+)?(?:selectProject|openDetail)\(/.test(proj), false, 'selectProject/openDetail must not run inside a useEffect');
  assert.equal(proj.includes('visible[0]'), false, 'ProjectsPanel must not reference the first visible project for auto-selection');
  assert.match(proj, /onClick=\{\(\) => void selectProject\(p\.id\)\}/, 'project tab click must trigger selectProject');
});
