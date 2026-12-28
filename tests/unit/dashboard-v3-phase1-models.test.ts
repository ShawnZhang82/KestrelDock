import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import os from 'node:os';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { AgentOperationsService } from '../../dispatcher/core/dispatcher/agent-operations-service.js';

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

test('normalizeTeamSummaries preserves lead, shared instructions and member metadata', () => {
  const { normalizeTeamSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const teams = normalizeTeamSummaries([{
    teamId: 'team_1', name: 'R', coordinationMode: 'supervisor',
    description: 'desc', leadAgentId: 'lead_a', leadRoleId: null, sharedInstructions: 'rule',
    members: [{ memberId: 'm1', agentId: 'custom_a', roleId: 'general/researcher', label: 'A', responsibility: 'res', personaHint: 'hint' },
              { memberId: 'm2', agentId: null, roleId: 'coding/reviewer', label: 'Rev' }],
  }]);
  assert.equal(teams[0].leadAgentId, 'lead_a');
  assert.equal(teams[0].sharedInstructions, 'rule');
  assert.equal(teams[0].members.length, 2);
  assert.equal(teams[0].members[0].label, 'A');
  assert.equal(teams[0].members[0].responsibility, 'res');
  assert.equal(teams[0].members[1].agentId, null);
  assert.equal(teams[0].members[1].role, 'coding/reviewer');
});

test('normalizeTeamRunSummary converts results dict to array, runId and winner precedence', () => {
  const { normalizeTeamRunSummary, normalizeTeamRunSummaries } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  const raw = {
    teamRunId: 'trun_42', mode: 'arena', status: 'succeeded', prompt: 'P', teamIds: ['t1', 't2'], rubric: ['speed'],
    results: {
      t1: { teamId: 't1', teamName: 'Alpha', status: 'succeeded', finalSummary: 'S1', durationMs: 120, memberResults: [{ memberId: 'm1', summary: 'ok', status: 'succeeded', roleId: 'general/researcher' }] },
      t2: { teamId: 't2', teamName: 'Beta', status: 'succeeded', finalSummary: 'S2' },
    },
    judgeVerdict: { winnerTeamId: 't2', winnerTeamName: 'Beta', rationale: 'better', scoresByTeamId: { t1: 7, t2: 9 }, judgedBy: 'judge_agent' },
    humanWinnerTeamId: 't1', humanWinnerNote: 'human prefers t1', createdAt: '2026-12-27T00:00:00Z',
  };
  const n = normalizeTeamRunSummary(raw);
  assert.equal(n.runId, 'trun_42');
  assert.equal(n.results.length, 2);
  assert.equal(n.results[0].summary, 'S1');
  assert.equal(n.results[0].score, 7);
  assert.equal(n.results[1].score, 9);
  assert.equal(n.results[0].memberResults[0].summary, 'ok');
  assert.equal(n.winnerTeamId, 't1');
  assert.equal(normalizeTeamRunSummaries([raw, { status: 'broken' }]).length, 1);
  const judgedOnly = normalizeTeamRunSummary({ ...raw, humanWinnerTeamId: null });
  assert.equal(judgedOnly.winnerTeamId, 't2');
});

test('agentDetailToFormValues and formValuesToUpsertBody roundtrip owner, version, compatibility', () => {
  const { agentDetailToFormValues, formValuesToUpsertBody } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');
  const f = agentDetailToFormValues({
    id: 'my_a', version: '1.2.3', owner: 'team-x', role: 'coding/scout',
    compatibility: { platforms: ['darwin', 'linux'], architectures: ['arm64'] },
  }, 'subagent');
  assert.equal(f.version, '1.2.3');
  assert.equal(f.owner, 'team-x');
  assert.deepEqual(Array.from(f.compatibility_platforms), ['darwin', 'linux']);
  assert.equal(f.compatibility_architectures, 'arm64');
  const body = formValuesToUpsertBody(f, true);
  assert.equal(body.version, '1.2.3');
  assert.equal(body.owner, 'team-x');
  assert.deepEqual(Array.from(body.compatibility.platforms), ['darwin', 'linux']);
  assert.deepEqual(Array.from(body.compatibility.architectures), ['arm64']);
  const dflt = agentDetailToFormValues({ id: 'new_a' }, 'assistant');
  assert.equal(dflt.version, '1.0.0');
  assert.equal(dflt.owner, 'local');
});

test('role mcp_tools and scheduling fields never silently widen or drop on save', () => {
  const { roleToFormState, buildRoleSaveBody } = loadPureTsModule('web/src/features/agents/role-form-model.ts');
  const f = roleToFormState('coding', 'scout', {
    adapter: 'generic_agent', soulContent: 'SOUL',
    mcp_tools: [{ server: 'ctx7', allow: ['resolve-library-id', 'query-docs'] }],
    queue_priority: -5, max_concurrent_tasks: 3,
  } as any);
  f.description = 'only desc changed';
  f.mcp_tools.push({ server: 'empty_srv', allow: [] });
  const body = buildRoleSaveBody(f);
  assert.deepEqual(JSON.parse(JSON.stringify(body.mcp_tools)), [{ server: 'ctx7', allow: ['resolve-library-id', 'query-docs'] }]);
  assert.equal(body.queue_priority, -5);
  assert.equal(body.max_concurrent_tasks, 3);
  f.max_concurrent_tasks = '';
  assert.equal(buildRoleSaveBody(f).max_concurrent_tasks, null);
  f.max_concurrent_tasks = '2.6';
  assert.equal(buildRoleSaveBody(f).max_concurrent_tasks, 3);
});

test('MCP form roundtrips cwd, concurrency/timeouts and args containing spaces', () => {
  const { mcpServerToFormState, buildMcpServerSaveBody } = loadPureTsModule('web/src/features/agents/mcp-server-form-model.ts');
  const st = mcpServerToFormState({
    id: 'fs_srv', transport: 'stdio', command: 'node', args: ['--config', '/my dir/cfg.json'],
    cwd: '/my work/dir', max_concurrency: 8, tool_timeout_seconds: 30, idle_ttl_seconds: 45,
    network_policy: 'local_only', enabled: true,
  } as any);
  const body = buildMcpServerSaveBody(st);
  assert.equal(body.cwd, '/my work/dir');
  assert.equal(body.max_concurrency, 8);
  assert.equal(body.tool_timeout_seconds, 30);
  assert.equal(body.idle_ttl_seconds, 45);
  assert.deepEqual(Array.from(body.args), ['--config', '/my dir/cfg.json']);
  const fresh = buildMcpServerSaveBody(mcpServerToFormState({ id: 'n', transport: 'streamable_http', url: 'https://x.test/mcp' } as any));
  assert.equal(fresh.max_concurrency, 2);
  assert.equal(fresh.tool_timeout_seconds, 180);
  assert.equal(fresh.idle_ttl_seconds, 600);
  assert.equal(fresh.cwd, undefined);
});

test('formatCapabilityBindingLabel formats model_id, model fallback and reasoning mode', () => {
  const { formatCapabilityBindingLabel } = loadPureTsModule('web/src/features/agents/role-form-model.ts');
  assert.equal(formatCapabilityBindingLabel({ backend: 'omlx', model_id: 'qwen3' }), 'omlx :: qwen3');
  assert.equal(formatCapabilityBindingLabel({ backend: 'b1', model: 'm2', reasoning_mode: 'high' }), 'b1 :: m2 (high)');
  assert.equal(formatCapabilityBindingLabel(undefined), '');
});

test('chat_exposure defaults to mode on create and honors stored exposure on edit; overlay ids recognized', () => {
  const { agentDetailToFormValues, isSystemOverlayAgentId } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');
  assert.equal(agentDetailToFormValues({}, 'subagent').chat_exposure, 'subagent');
  assert.equal(agentDetailToFormValues({ chat_exposure: 'assistant' }, 'subagent').chat_exposure, 'assistant');
  assert.equal(isSystemOverlayAgentId('general-assistant'), true);
  assert.equal(isSystemOverlayAgentId('ops-assistant'), true);
  assert.equal(isSystemOverlayAgentId('builtin:x'), true);
  assert.equal(isSystemOverlayAgentId('role:a/b'), true);
  assert.equal(isSystemOverlayAgentId('my_custom'), false);
});

test('team form builds create/update bodies with mixed members and mutually exclusive leads', () => {
  const { emptyTeamFormState, teamSummaryToFormState, buildTeamSaveBody, validateTeamForm } = loadPureTsModule('web/src/features/agents/team-form-model.ts');
  const s = emptyTeamFormState();
  assert.ok(validateTeamForm(s));
  s.name = ' 红队 '; s.leadKind = 'role'; s.leadRefId = 'coding/lead'; s.sharedInstructions = '共享纪律';
  s.members = [
    { kind: 'agent', refId: 'custom_a', label: '审查A', responsibility: '找漏洞', personaHint: '' },
    { memberId: 'custom_m', kind: 'role', refId: 'coding/reviewer', label: '', responsibility: '', personaHint: '严格' },
  ];
  assert.equal(validateTeamForm(s), null);
  const b = buildTeamSaveBody(s) as any;
  assert.equal(b.team_id, undefined);
  assert.equal(b.name, '红队');
  assert.equal(b.lead_role_id, 'coding/lead');
  assert.equal(b.lead_agent_id, null);
  assert.equal(b.shared_instructions, '共享纪律');
  assert.equal(b.members[0].agentId, 'custom_a');
  assert.equal(b.members[1].roleId, 'coding/reviewer');
  assert.equal(b.members[1].memberId, 'custom_m');
  s.leadKind = 'agent'; s.leadRefId = 'lead_agent_x';
  const b2 = buildTeamSaveBody(s) as any;
  assert.equal(b2.lead_agent_id, 'lead_agent_x');
  assert.equal(b2.lead_role_id, null);

  const back = teamSummaryToFormState({
    id: 't1', name: 'T', mode: 'pipeline', leadRoleId: 'coding/reviewer', sharedInstructions: 'si',
    members: [{ memberId: 'm1', agentId: null, role: 'coding/reviewer', roleId: 'coding/reviewer', label: 'L', personaHint: 'P' }],
  });
  assert.equal(back.coordinationMode, 'pipeline');
  assert.equal(back.leadKind, 'role');
  assert.equal(back.members[0].kind, 'role');
  assert.equal(back.members[0].refId, 'coding/reviewer');
  assert.equal(back.members[0].personaHint, 'P');
});

test('schedule model builds cron/interval/event payloads and rejects bad JSON before request', () => {
  const { emptyScheduleFormValues, buildScheduleBody, scheduleToFormValues } = loadPureTsModule('web/src/features/agents/schedule-form-model.ts');
  const v = { ...emptyScheduleFormValues(), name: 'S', targetId: 'a1', triggerKind: 'interval', intervalSeconds: '120', timezone: 'Asia/Shanghai' };
  const b = buildScheduleBody(v);
  assert.equal(b.trigger_kind, 'interval');
  assert.equal(b.interval_seconds, 120);
  assert.equal(b.timezone, 'Asia/Shanghai');
  v.triggerKind = 'event'; v.eventType = 'git_commit';
  assert.equal(buildScheduleBody(v).event_type, 'git_commit');
  assert.throws(() => buildScheduleBody({ ...v, inputsText: '{bad json' }), /JSON/);
  assert.throws(() => buildScheduleBody({ ...v, inputsText: '[1,2]' }), /JSON/);
  const vIntBad = { ...emptyScheduleFormValues(), name: 'I', targetId: 'a1', triggerKind: 'interval', intervalSeconds: '0' };
  assert.throws(() => buildScheduleBody(vIntBad), /间隔/);
  const back = scheduleToFormValues({ scheduleId: 'sc1', name: 'X', enabled: true, targetKind: 'workflow', targetId: 'wf1', triggerKind: 'event', eventType: 'deploy_done', memoryNamespace: 'ns_sched', inputs: { a: 1 } } as any);
  assert.equal(back.triggerKind, 'event');
  assert.equal(back.eventType, 'deploy_done');
  assert.equal(back.memoryNamespace, 'ns_sched');
  assert.ok(back.inputsText.includes('"a"'));
});

test('extractChatTeamRunId reads non-empty teamRunId from message metadata only', () => {
  const { extractChatTeamRunId } = loadPureTsModule('web/src/lib/domain-normalizers.ts');
  assert.equal(extractChatTeamRunId({ metadata: { teamRunId: 'tr_1' } }), 'tr_1');
  assert.equal(extractChatTeamRunId({ metadata: {} }), null);
  assert.equal(extractChatTeamRunId({}), null);
  assert.equal(extractChatTeamRunId({ metadata: { teamRunId: '' } }), null);
  assert.equal(extractChatTeamRunId(null), null);
});

test('real getAgentConfigView returns compatibility and description-only edit roundtrips it via upsertAgent', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p1-compat-'));
  try {
    const base = loadConfig({ projectRoot: process.cwd() });
    const roles = RoleRegistry.load(process.cwd(), base.paths.rolesRegistry, { userRolesDir: path.join(tmp, 'user-roles') });
    const registry = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'), { overlaysPath: path.join(tmp, 'agent-overlays.yaml') });
    registry.upsertAgent({
      id: 'compat_agent', role: 'general/researcher', version: '1.0.0', owner: 'local',
      compatibility: { platforms: ['darwin'], architectures: ['arm64'] },
      soul: 'Soul baseline',
    });
    const view = AgentOperationsService.prototype.getAgentConfigView.call(
      { agentRegistry: registry, getRegistry: () => roles },
      'compat_agent',
    );
    assert.ok(view?.agent, 'view exists');
    assert.deepEqual(JSON.parse(JSON.stringify(view!.agent['compatibility'])), { platforms: ['darwin'], architectures: ['arm64'] });

    const { agentDetailToFormValues, formValuesToUpsertBody } = loadPureTsModule('web/src/features/agents/agent-form-payload.ts');
    const form = agentDetailToFormValues(view!.agent as any, 'assistant');
    form.description = 'only description edited in UI';
    const body = formValuesToUpsertBody(form, true);
    registry.upsertAgent({ id: 'compat_agent', ...(body as any) });
    assert.deepEqual(JSON.parse(JSON.stringify(registry.getAgent('compat_agent')?.compatibility)), { platforms: ['darwin'], architectures: ['arm64'] });

    // Explicit clear should still work when user empties the fields
    const cleared = formValuesToUpsertBody({ ...form, compatibility_platforms: [], compatibility_architectures: '' }, true);
    registry.upsertAgent({ id: 'compat_agent', ...(cleared as any) });
    const afterClear = (registry.getAgent('compat_agent')?.compatibility ?? {}) as { platforms?: string[]; architectures?: string[] };
    assert.equal((afterClear.platforms ?? []).length, 0);
    assert.equal((afterClear.architectures ?? []).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatScheduleRunErrorSummary surfaces error or summary text from run records', () => {
  const { formatScheduleRunErrorSummary } = loadPureTsModule('web/src/features/agents/schedule-form-model.ts');
  assert.equal(formatScheduleRunErrorSummary({ status: 'failed', summary: 'preflight timeout: boom' }), 'preflight timeout: boom');
  assert.equal(formatScheduleRunErrorSummary({ status: 'failed', error: 'err field', summary: 'sum' }), 'err field');
  assert.equal(formatScheduleRunErrorSummary({ status: 'succeeded', summary: '' }), '');
});
