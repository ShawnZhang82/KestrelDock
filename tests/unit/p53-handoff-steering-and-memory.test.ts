import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  buildAgentHandoffEnvelope,
  collectWorkspacePreEvidence,
  formatHandoffEnvelopesForPrompt,
} from '../../dispatcher/core/agent-handoff.js';
import {
  GroupChatOrchestrator,
  type GroupRunMemberParams,
} from '../../dispatcher/core/group-chat-orchestrator.js';
import {
  saveProjectVerificationSpec,
  scaffoldVerificationSpecFromWorkspace,
} from '../../dispatcher/core/project-verification.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { isTenantScopedApiPath } from '../../dispatcher/web/auth.js';
import { handleSchedulesRoutes } from '../../dispatcher/web/routes/schedules.js';

const REPO_ROOT = process.cwd();

test('P53.1: AgentHandoffEnvelopeV1 structures facts, artifacts, risks and flows across dependent group tasks', async () => {
  const env = buildAgentHandoffEnvelope({
    fromMemberKey: 'm1',
    fromLabel: 'Architect',
    roleId: 'general/researcher',
    status: 'succeeded',
    goalContract: '设计认证模块接口',
    summary: '已完成 `src/auth.ts:12` 接口设计。\n风险：需要兼容旧版会话鉴权格式（禁止明文 Bearer sk-secret123456）。',
    files: [{ name: 'auth-spec.md', source: 'workspace', runId: 'r1', relativePath: 'docs/auth-spec.md', downloadUrl: '/dl', sizeBytes: 512 }],
    expectedDeliverable: '认证接口文档',
  });
  assert.equal(env.version, '1');
  assert.equal(env.artifactRefs.length, 1);
  assert.equal(env.artifactRefs[0]!.path, 'docs/auth-spec.md');
  assert.ok(env.verifiedFacts.some((f) => f.includes('src/auth.ts:12')));
  assert.ok(env.openRisks.some((r) => r.includes('兼容旧版会话鉴权格式')));
  assert.equal(env.summary.includes('sk-secret123456'), false, 'handoff summary must redact secrets');

  const formatted = formatHandoffEnvelopesForPrompt([env]);
  assert.ok(formatted.includes('AgentHandoffEnvelope v1'));
  assert.ok(formatted.includes('`docs/auth-spec.md`'));
});

test('P53.2: collectWorkspacePreEvidence collects bounded directory entries & verification contract and injects into discussion round 1', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p53-pre-'));
  const ws = path.join(tmp, 'proj');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'ignored.js'), '', 'utf8');
  const spec = scaffoldVerificationSpecFromWorkspace(ws, 'p53-demo');
  saveProjectVerificationSpec(ws, spec);

  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const pre = collectWorkspacePreEvidence(ws);
    assert.ok(pre);
    assert.ok(pre.entries.some((e) => e.includes('src/index.ts')));
    assert.equal(pre.entries.some((e) => e.includes('node_modules')), false, 'node_modules must be skipped');
    assert.ok(pre.verificationContractSummary?.includes('p53-demo'));
    assert.ok(pre.formattedText.includes('0-token 确定性预采集'));

    const threadId = 'chat_p53_disc';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'm1', roleId: 'coding/reviewer', label: 'Reviewer', isCoordinator: false },
      ],
      policy: 'all_discuss',
    });
    const turn = store.createGroupTurn({ threadId, prompt: '讨论架构重构方案', mentionMemberIds: [], mode: 'all_discuss' });
    const discPrompts: string[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        if (p.purpose === 'discussion') {
          discPrompts.push(p.prompt);
          return { taskRunId: null, status: 'succeeded', summary: '基于 src/index.ts 提出重构建议。' };
        }
        return {
          taskRunId: null,
          status: 'succeeded',
          summary: JSON.stringify({ action: 'direct', directReply: '# 重构定稿\n\n基于 `src/index.ts:1`。', assignments: [] }),
        };
      },
    });
    await orch.runTurn(turn.turnId, { targetId: 'team_p53', discussionRounds: 1, artifactWorkspaceDir: ws });
    assert.equal(discPrompts.length, 1);
    assert.ok(discPrompts[0]!.includes('0-token 确定性预采集'));
    assert.ok(discPrompts[0]!.includes('p53-demo'));
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P53.3: Mid-Flight Steering injects user correction into subsequent dependent batch & summary without cancelling turn', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p53-steer-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    const threadId = 'chat_p53_steer';
    store.replaceGroupMembers(threadId, {
      members: [
        { memberKey: 'lead', roleId: 'general/researcher', label: 'Lead', isCoordinator: true },
        { memberKey: 'm1', roleId: 'general/researcher', label: 'Analyst', isCoordinator: false },
        { memberKey: 'm2', roleId: 'coding/writer', label: 'Writer', isCoordinator: false },
      ],
      policy: 'smart_host',
    });
    const turn = store.createGroupTurn({
      threadId,
      prompt: '先分析后产出交付方案',
      mentionMemberIds: [],
      mode: 'host_plan',
      tenantId: 'tenant-a',
    });

    const calls: GroupRunMemberParams[] = [];
    const orch = new GroupChatOrchestrator({
      stateStore: store,
      runMember: async (p) => {
        calls.push(p);
        if (p.purpose === 'plan') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              action: 'delegate',
              assignments: [
                { memberKey: 'm1', subTask: '分析需求', expectedDeliverable: '需求分析', dependsOn: [] },
                { memberKey: 'm2', subTask: '编写方案', expectedDeliverable: '最终方案', dependsOn: ['m1'] },
              ],
            }),
          };
        }
        if (p.purpose === 'execute' && p.member.memberKey === 'm1') {
          // Simulate user injecting a steering instruction mid-flight while batch 1 is running
          assert.throws(
            () => orch.steerTurn(turn.turnId, '越权纠偏', 'tenant-b'),
            /another tenant/i,
          );
          const steered = orch.steerTurn(turn.turnId, '必须保留暗色主题并兼容低配 VPS', 'tenant-a');
          assert.equal(steered.ok, true);
          assert.equal(steered.queuedCount, 1);
          return {
            taskRunId: 'run_m1',
            status: 'succeeded',
            summary: '需求分析完成，核心指标已明确。',
          };
        }
        if (p.purpose === 'review') {
          return {
            taskRunId: null,
            status: 'succeeded',
            summary: JSON.stringify({
              verdicts: [
                { memberKey: 'm1', approved: true, issues: '', reworkHint: '' },
                { memberKey: 'm2', approved: true, issues: '', reworkHint: '' },
              ],
            }),
          };
        }
        return { taskRunId: null, status: 'succeeded', summary: '已按暗色主题与低配 VPS 约束完成。' };
      },
    });

    await orch.runTurn(turn.turnId, { targetId: 'team_steer', tenantId: 'tenant-a', maxReworkRounds: 0 });

    const m2Call = calls.find((c) => c.purpose === 'execute' && c.member.memberKey === 'm2');
    assert.ok(m2Call);
    assert.ok(m2Call.prompt.includes('AgentHandoffEnvelope v1'), 'dependent member must receive structured handoff envelope');
    assert.ok(m2Call.prompt.includes('必须保留暗色主题并兼容低配 VPS'), 'dependent member must receive mid-flight steering');

    const summaryCall = calls.find((c) => c.purpose === 'summary');
    assert.ok(summaryCall?.prompt.includes('必须保留暗色主题并兼容低配 VPS'), 'summary must also honor mid-flight steering');

    const msgs = store.listChatMessages(threadId, { limit: 30, tenantId: 'tenant-a' });
    assert.ok(msgs.some((m) => (m.metadata as Record<string, unknown>)['stage'] === 'steering'));

    // Auth whitelist & Dashboard wiring checks
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-chat/threads/chat_1/group/steer'), true);
    assert.equal(isTenantScopedApiPath('GET', '/api/agent-chat/threads/chat_1/group/steer'), false);
    const barSrc = fs.readFileSync(path.join(REPO_ROOT, 'web/src/features/chat/GroupChatBar.tsx'), 'utf8');
    assert.ok(barSrc.includes('data-group-steer-bar'));
    assert.ok(barSrc.includes('data-group-steer-input'));
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P53.4: SQLite FTS5 episodic memory retrieval, tenant isolation, and rule proposal/confirmation lifecycle', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p53-mem-'));
  const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
  try {
    store.putAgentMemoryEntry({
      namespace: 'agent:ops-assistant',
      entryKey: 'ep:nanjing_timeout',
      kind: 'episodic',
      summary: '南京节点直连 GitHub 超时，切换 Hub 内网缓存源后 9 秒完成升级',
      value: { node: 'nanjing-vps', fix: 'use hub_cache release mirror' },
      tenantId: 'tenant-a',
    });
    store.putAgentMemoryEntry({
      namespace: 'agent:ops-assistant',
      entryKey: 'ep:other_tenant',
      kind: 'episodic',
      summary: '南京节点直连 GitHub 超时 — 租户 B 私有记录',
      value: { secret: 'tenant-b-only' },
      tenantId: 'tenant-b',
    });

    // Propose a rule draft (status='proposed') — must NOT appear in default active search
    const draft = store.proposeAgentRuleMemory({
      namespace: 'agent:ops-assistant',
      entryKey: 'rule:hub_cache_first',
      ruleText: '所有中国大陆节点升级必须优先使用 Hub 内网缓存源，禁止回退直连 GitHub',
      tenantId: 'tenant-a',
    });
    assert.equal(draft.kind, 'rule');
    assert.equal(draft.status, 'proposed');

    const activeBefore = store.searchAgentMemory('agent:ops-assistant', {
      query: '南京节点 Hub 缓存升级',
      tenantId: 'tenant-a',
      limit: 5,
    });
    assert.equal(activeBefore.length, 1);
    assert.equal(activeBefore[0]!.entry.entryKey, 'ep:nanjing_timeout');
    assert.equal(activeBefore[0]!.matchSource, 'fts5');
    assert.equal(activeBefore.some((h) => h.entry.entryKey === 'ep:other_tenant'), false, 'must isolate tenants');

    // Confirm the rule -> becomes active and ranks #1 with active-rule boost
    const confirmed = store.confirmAgentRuleMemory('agent:ops-assistant', 'rule:hub_cache_first', 'tenant-a');
    assert.ok(confirmed);
    assert.equal(confirmed.status, 'active');

    const activeAfter = store.searchAgentMemory('agent:ops-assistant', {
      query: 'Hub 内网缓存源 升级',
      tenantId: 'tenant-a',
      limit: 5,
    });
    assert.ok(activeAfter.length >= 2);
    assert.equal(activeAfter[0]!.entry.entryKey, 'rule:hub_cache_first', 'confirmed active rule should rank first');

    // Verify auth whitelist & HTTP search/rules route dispatch
    assert.equal(isTenantScopedApiPath('GET', '/api/agent-memory/agent%3Aops-assistant/search'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-memory/agent%3Aops-assistant/rules'), true);
    assert.equal(isTenantScopedApiPath('POST', '/api/agent-memory/agent%3Aops-assistant/rules/r1/confirm'), true);

    let status = 0;
    let bodyText = '';
    const req = Readable.from([]) as any;
    req.method = 'GET';
    req.url = '/api/agent-memory/agent%3Aops-assistant/search?q=' + encodeURIComponent('内网缓存');
    const res = {
      writeHead(s: number) { status = s; return this; },
      setHeader() {},
      end(c?: unknown) { if (c) bodyText = String(c); },
    } as any;
    const handled = await handleSchedulesRoutes({
      req,
      res,
      method: 'GET',
      url: new URL('http://localhost' + req.url),
      pathname: '/api/agent-memory/agent%3Aops-assistant/search',
      apiPrincipal: { platformWide: false, tenantId: 'tenant-a' },
      dispatcher: {
        searchAgentMemory: (ns: string, opts: any) => store.searchAgentMemory(ns, opts),
      },
    } as any);
    assert.equal(handled, true);
    assert.equal(status, 200);
    const parsed = JSON.parse(bodyText) as { hits: Array<{ entry: { entryKey: string } }> };
    assert.ok(parsed.hits.some((h) => h.entry.entryKey === 'rule:hub_cache_first'));
  } finally {
    store.close();
    await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
