import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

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
    require: (id: string) => { throw new Error(`Unexpected runtime import: ${id}`); },
  });
  new vm.Script(output, { filename }).runInContext(context);
  return module.exports;
}

const m = loadPureTsModule('web/src/lib/domain-normalizers.ts');

test('composerStateForThread maps team, arena and agent threads to composer mode and targets', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(m.composerStateForThread({ targetKind: 'team', targetId: 'team_alpha' }))), {
    mode: 'team',
    teamId: 'team_alpha',
    arenaTeamIds: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(m.composerStateForThread({ targetKind: 'arena', targetId: 't1, t2' }))), {
    mode: 'arena',
    teamId: '',
    arenaTeamIds: ['t1', 't2'],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(m.composerStateForThread({ targetKind: 'agent', targetId: 'kimi_code_assistant' }))), {
    mode: 'agent',
    agentId: 'kimi_code_assistant',
    teamId: '',
    arenaTeamIds: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(m.composerStateForThread(null))), {
    mode: 'agent',
    teamId: '',
    arenaTeamIds: [],
  });
});

test('normalizeTeamRunSummary preserves archived flag and linked threadId', () => {
  const r = m.normalizeTeamRunSummary({ teamRunId: 'trun_1', mode: 'single_team', status: 'succeeded', prompt: 'hi', archived: true, threadId: 'chat_123' });
  assert.equal(r.runId, 'trun_1');
  assert.equal(r.archived, true);
  assert.equal(r.threadId, 'chat_123');
});

test('TeamsPanel initiates team conversations in Chat page and manages run archive/delete instead of inline run forms', () => {
  const root = process.cwd();
  const src = fs.readFileSync(path.join(root, 'web/src/features/agents/TeamsPanel.tsx'), 'utf8');
  assert.equal(src.includes('api.runTeam('), false, 'TeamsPanel must not directly call api.runTeam in config page');
  assert.ok(src.includes("p48LauncherMode === 'arena'"), 'P48 api.runArena calls stay scoped to the arena launcher modal, not plain team chat');
  assert.equal(src.includes('runPromptFor'), false, 'TeamsPanel inline run prompt state removed');
  assert.ok(src.includes('onChatWithTeam'), 'TeamsPanel delegates starting team chat to App');
  assert.ok(src.includes('updateTeamRunArchived'));
  assert.ok(src.includes('deleteTeamRun'));
});

test('OmniComposer receives controlled mode/team props so App can switch to team mode on navigation or thread select', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'web/src/features/chat/OmniComposer.tsx'), 'utf8');
  assert.equal(src.includes('useState<ComposerMode>'), false, 'composer mode must be controlled via props');
});

test('ArenaRunDetailModal offers archive and delete actions for team run details', () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'web/src/components/ArenaRunDetailModal.tsx'), 'utf8');
  assert.ok(src.includes('updateTeamRunArchived'));
  assert.ok(src.includes('deleteTeamRun'));
  assert.ok(src.includes('归档'));
});
