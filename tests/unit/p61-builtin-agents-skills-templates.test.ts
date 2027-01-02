import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeDispatcher } from '../../dispatcher/runtime.js';
import {
  BUILTIN_SYSTEM_ASSISTANT_IDS,
  defaultAvatarForAgent,
  isBuiltinSystemAssistantId,
} from '../../dispatcher/core/agent-display.js';
import {
  CODING_ASSISTANT_DEFAULT_SOUL,
  OFFICE_ASSISTANT_DEFAULT_SOUL,
  getSystemAssistantDefaultSoul,
  type AgentEffectivePreview,
} from '../../dispatcher/core/agent-effective-config.js';
import { enableKeylessWebSearch } from '../../dispatcher/core/onboarding-service.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P61.1: 4 protected system assistants load with default souls/skills/tools, support overlays & reset, and refuse delete/hide', async () => {
  const tmpDir = makeTempDir('kdk-p61-agents-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_AGENTS_FILE: process.env['KESTRELDOCK_AGENTS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
    KESTRELDOCK_MCP_SERVERS_FILE: process.env['KESTRELDOCK_MCP_SERVERS_FILE'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');
  process.env['KESTRELDOCK_MCP_SERVERS_FILE'] = path.join(tmpDir, 'mcp_servers.yaml');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });

  try {
    assert.deepEqual(
      [...BUILTIN_SYSTEM_ASSISTANT_IDS],
      ['general-assistant', 'coding-assistant', 'office-assistant', 'ops-assistant'],
    );
    assert.equal(isBuiltinSystemAssistantId('coding-assistant'), true);
    assert.equal(isBuiltinSystemAssistantId('office-assistant'), true);
    assert.equal(defaultAvatarForAgent('coding-assistant'), '💻');
    assert.equal(defaultAvatarForAgent('office-assistant'), '📄');

    // All 4 system assistants are registered and enabled as daily chat assistants
    for (const id of BUILTIN_SYSTEM_ASSISTANT_IDS) {
      const entry = dispatcher.agentRegistry.getAgent(id);
      assert.ok(entry, `system assistant ${id} must be registered`);
      assert.equal(entry.chat_exposure, 'assistant');
      assert.equal(entry.effective_enabled, true);
    }

    // Verify coding-assistant definition, default soul & read-only skill ceiling
    const coding = dispatcher.agentRegistry.getAgent('coding-assistant')!;
    assert.equal(coding.role, 'coding/scout');
    assert.deepEqual(coding.skills, ['coding/code-review', 'coding/root-cause-debug']);
    assert.equal(getSystemAssistantDefaultSoul('coding-assistant'), CODING_ASSISTANT_DEFAULT_SOUL);
    const codingDetail = dispatcher.getAgentConfig('coding-assistant');
    assert.ok(codingDetail);
    assert.equal(codingDetail.agent.effective_soul, CODING_ASSISTANT_DEFAULT_SOUL);
    const codingEff = codingDetail.agent.effective as AgentEffectivePreview | undefined;
    assert.equal(codingEff?.soul_source, 'system_default');

    // Verify office-assistant definition, default soul & Office generation tools/skills
    const office = dispatcher.agentRegistry.getAgent('office-assistant')!;
    assert.equal(office.role, 'office/doc_assistant');
    assert.deepEqual(office.extra_tools, ['office_read', 'office_create_docx', 'office_create_xlsx', 'office_create_pptx']);
    assert.deepEqual(office.skills, [
      'office/word-docs',
      'office/spreadsheet-modeling',
      'office/presentation-design',
      'writing/structured-brief',
    ]);
    assert.equal(getSystemAssistantDefaultSoul('office-assistant'), OFFICE_ASSISTANT_DEFAULT_SOUL);
    const officeDetail = dispatcher.getAgentConfig('office-assistant');
    assert.ok(officeDetail);
    assert.equal(officeDetail.agent.effective_soul, OFFICE_ASSISTANT_DEFAULT_SOUL);
    const officeEff = officeDetail.agent.effective as AgentEffectivePreview | undefined;
    assert.equal(officeEff?.soul_source, 'system_default');
    assert.ok(officeEff?.builtin_tools.includes('office_create_xlsx'));
    assert.ok(officeEff?.builtin_tools.includes('office_create_pptx'));

    // Protection: coding-assistant and office-assistant cannot be hidden or deleted
    for (const id of ['coding-assistant', 'office-assistant'] as const) {
      assert.throws(() => dispatcher.agentRegistry.upsertAgentOverlay(id, { hidden: true }), /cannot be deleted or hidden/);
      assert.throws(() => dispatcher.agentRegistry.deleteAgent(id), /cannot be deleted/);
    }

    // Overlay customization + restore default works cleanly for coding-assistant
    dispatcher.agentRegistry.upsertAgentOverlay('coding-assistant', {
      nickname: '架构审查官',
      max_turns: 12,
    });
    const customized = dispatcher.agentRegistry.getAgent('coding-assistant')!;
    assert.equal(customized.nickname, '架构审查官');
    assert.equal(customized.max_turns, 12);
    assert.equal(customized.has_local_override, true);

    dispatcher.agentRegistry.resetAgentOverride('coding-assistant');
    const restored = dispatcher.agentRegistry.getAgent('coding-assistant')!;
    assert.equal(restored.nickname, undefined);
    assert.equal(restored.max_turns, 20);
    assert.equal(restored.has_local_override, false);
  } finally {
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P61.2: 9 standardized shared skills load cleanly under roles/_skills/', async () => {
  const tmpDir = makeTempDir('kdk-p61-skills-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });

  try {
    const skills = dispatcher.roleManager.listSkills();
    const ids = new Set(skills.map((s) => s.id));
    assert.ok(skills.length >= 9, `expected >= 9 shared skills, got ${skills.length}`);
    for (const expectedId of [
      'coding/code-review',
      'coding/root-cause-debug',
      'writing/structured-brief',
      'data/csv-log-audit',
      'research/web-fact-check',
      'office/word-docs',
      'office/spreadsheet-modeling',
      'office/presentation-design',
      'office/google-workspace',
    ]) {
      assert.ok(ids.has(expectedId), `missing expected shared skill: ${expectedId}`);
    }
  } finally {
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P61.4: enableKeylessWebSearch & POST /api/onboarding/enable-web-search idempotently configure DuckDuckGo MCP via user overrides without touching builtin role.yaml', async () => {
  const tmpDir = makeTempDir('kdk-p61-websearch-');
  const prevEnv = {
    KESTRELDOCK_DATA_DIR: process.env['KESTRELDOCK_DATA_DIR'],
    KESTRELDOCK_AGENTS_FILE: process.env['KESTRELDOCK_AGENTS_FILE'],
    KESTRELDOCK_USER_ROLES_DIR: process.env['KESTRELDOCK_USER_ROLES_DIR'],
    KESTRELDOCK_MCP_SERVERS_FILE: process.env['KESTRELDOCK_MCP_SERVERS_FILE'],
  };
  process.env['KESTRELDOCK_DATA_DIR'] = tmpDir;
  process.env['KESTRELDOCK_AGENTS_FILE'] = path.join(tmpDir, 'agents.yaml');
  process.env['KESTRELDOCK_USER_ROLES_DIR'] = path.join(tmpDir, 'roles');
  process.env['KESTRELDOCK_MCP_SERVERS_FILE'] = path.join(tmpDir, 'mcp_servers.yaml');

  const builtinResearcherYaml = path.resolve(process.cwd(), 'roles/general/researcher/role.yaml');
  const builtinBefore = fs.readFileSync(builtinResearcherYaml, 'utf8');

  const dispatcher = createRuntimeDispatcher({ profileName: 'cross-platform-llamacpp' });
  await dispatcher.init({ recoverOrphaned: false });
  const web = new KestrelDockWebServer(dispatcher, { host: '127.0.0.1', port: 0, allowRemote: false });
  const info = await web.start();

  try {
    // First call via HTTP endpoint enables duckduckgo MCP + user role override + general-assistant overlay
    const res1 = await fetch(`${info.url}/api/onboarding/enable-web-search`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as { ok: boolean; serverId?: string; alreadyConfigured?: boolean };
    assert.equal(json1.ok, true);
    assert.equal(json1.serverId, 'duckduckgo');
    assert.equal(json1.alreadyConfigured, false);

    // Verify MCP server persisted
    const srv = dispatcher.mcpPool.getServer('duckduckgo');
    assert.ok(srv);
    assert.equal(srv.enabled, true);
    assert.equal(srv.network_policy, 'allow_egress');

    // Verify user-layer role override took effect AND built-in role.yaml was untouched
    const effectiveRole = dispatcher.registry.get('general/researcher');
    assert.ok(effectiveRole);
    assert.equal(effectiveRole.data_policy, 'cloud_allowed');
    assert.ok(effectiveRole.mcp_tools.some((b) => b.server === 'duckduckgo' && b.allow.includes('*')));
    assert.equal(fs.readFileSync(builtinResearcherYaml, 'utf8'), builtinBefore, 'shipped role.yaml must never be mutated');

    // Verify general-assistant overlay bound duckduckgo + cloud_allowed
    const ga = dispatcher.agentRegistry.getAgent('general-assistant')!;
    assert.equal(ga.data_policy, 'cloud_allowed');
    assert.ok((ga.mcp_tools ?? []).some((b) => b.server === 'duckduckgo' && b.allow.includes('*')));

    // Second call is cleanly idempotent
    const res2 = await enableKeylessWebSearch(dispatcher);
    assert.equal(res2.ok, true);
    assert.equal(res2.alreadyConfigured, true);
  } finally {
    await web.close();
    dispatcher.shutdown();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P61.1 + P61.3 + P61.4 UI contracts: chat-tree single-node Simple-mode folding, CreateGroupModal starter templates, and OnboardingChecklistCard 1-click web search', async () => {
  const loader = createWebModuleLoader();

  // 1. chat-tree-model: 4 system assistants ordered correctly + ops-assistant folds in Simple single-node mode when empty
  const { buildChatTree, isSystemAssistantId } = loader.load('web/src/lib/chat-tree-model.ts');
  assert.equal(isSystemAssistantId('coding-assistant'), true);
  assert.equal(isSystemAssistantId('office-assistant'), true);

  const sampleAgents = [
    { id: 'ops-assistant', role: 'ops/operator', chat_exposure: 'assistant', effective_enabled: true, chat_pinned: true, description: '运维管家' },
    { id: 'office-assistant', role: 'office/doc_assistant', chat_exposure: 'assistant', effective_enabled: true, chat_pinned: true, description: '文档与数据助手' },
    { id: 'coding-assistant', role: 'coding/scout', chat_exposure: 'assistant', effective_enabled: true, chat_pinned: true, description: '编程助手' },
    { id: 'general-assistant', role: 'general/researcher', chat_exposure: 'assistant', effective_enabled: true, chat_pinned: true, description: '通用助手' },
  ];

  // Single-node Simple Mode with no ops threads -> ops-assistant folds into unpinnedAgentNodes
  const simpleSingle = buildChatTree({
    agents: sampleAgents,
    teams: [],
    threads: [],
    showArchived: false,
    query: '',
    uiMode: 'simple',
    localNodeOnly: true,
  });
  assert.deepEqual(
    Array.from(simpleSingle.agentNodes, (n: { id: string }) => n.id),
    ['general-assistant', 'coding-assistant', 'office-assistant'],
  );
  assert.deepEqual(
    Array.from(simpleSingle.unpinnedAgentNodes, (n: { id: string }) => n.id),
    ['ops-assistant'],
  );

  // Explicit user pin (chat_pinned_explicit: true) keeps ops-assistant in agentNodes even in Simple single-node mode
  const explicitPinSimple = buildChatTree({
    agents: sampleAgents.map((a) => (a.id === 'ops-assistant' ? { ...a, chat_pinned_explicit: true } : a)),
    teams: [],
    threads: [],
    showArchived: false,
    query: '',
    uiMode: 'simple',
    localNodeOnly: true,
  });
  assert.deepEqual(
    Array.from(explicitPinSimple.agentNodes, (n: { id: string }) => n.id),
    ['general-assistant', 'coding-assistant', 'office-assistant', 'ops-assistant'],
  );
  assert.equal(explicitPinSimple.unpinnedAgentNodes.length, 0);

  // Pro Mode or Multi-node -> all 4 stay in agentNodes in canonical rank order
  const proSingle = buildChatTree({
    agents: sampleAgents,
    teams: [],
    threads: [],
    showArchived: false,
    query: '',
    uiMode: 'pro',
    localNodeOnly: true,
  });
  assert.deepEqual(
    Array.from(proSingle.agentNodes, (n: { id: string }) => n.id),
    ['general-assistant', 'coding-assistant', 'office-assistant', 'ops-assistant'],
  );

  const simpleMulti = buildChatTree({
    agents: sampleAgents,
    teams: [],
    threads: [],
    showArchived: false,
    query: '',
    uiMode: 'simple',
    localNodeOnly: false,
  });
  assert.equal(simpleMulti.agentNodes.length, 4);
  assert.equal(simpleMulti.unpinnedAgentNodes.length, 0);

  // Starter prompts exist for coding-assistant and office-assistant
  const { getStarterPrompts } = loader.load('web/src/lib/starter-prompts.ts');
  assert.equal(getStarterPrompts({ lang: 'zh', mode: 'agent', agentId: 'coding-assistant' })[0].id, 'coding-review-diff');
  assert.equal(getStarterPrompts({ lang: 'zh', mode: 'agent', agentId: 'office-assistant' })[0].id, 'office-docx-brief');

  // 2. CreateGroupModal renders 3 starter group templates and populates form on click
  const { CreateGroupModal } = loader.load('web/src/features/chat/CreateGroupModal.tsx');
  const modalAgents = [
    ...sampleAgents,
    { id: 'builtin:coding/reviewer', role: 'coding/reviewer', chat_exposure: 'subagent', effective_enabled: true, description: 'Reviewer' },
    { id: 'builtin:coding/patcher', role: 'coding/patcher', chat_exposure: 'subagent', effective_enabled: true, description: 'Patcher' },
  ];
  const gm = loader.mount(CreateGroupModal, {
    zh: true,
    agents: modalAgents,
    onClose: () => {},
    onCreated: () => {},
  });
  assert.equal(gm.queryAll('[data-group-starter-template]').length, 3, 'renders all 3 starter group templates');
  gm.click('[data-group-starter-template="code-review-delivery"]');
  const nameInput = gm.query('[data-create-group-name]');
  assert.equal(nameInput?.props?.value, '代码评审与修改组');
  assert.equal(gm.query('[data-group-starter-template="code-review-delivery"]')?.props?.['aria-pressed'], true);
  assert.ok(gm.text().includes('coding-assistant'));
  assert.ok(gm.text().includes('builtin:coding/reviewer'));
  gm.unmount();

  // 3. OnboardingChecklistCard renders 1-click keyless web search button and updates status on click
  const { OnboardingChecklistCard } = loader.load('web/src/components/OnboardingChecklistCard.tsx');
  let webSearchCalls = 0;
  let notifiedRefresh = 0;
  const cl = loader.mount(OnboardingChecklistCard, {
    zh: true,
    onboarding: {
      modelReady: true,
      modelStatus: 'ready',
      needsSetup: false,
      configuredBackendsCount: 1,
      usableBackendsCount: 1,
      boundCoreSlotsCount: 4,
      activeDefaultBackend: 'deepseek',
      activeDefaultModel: 'deepseek-chat',
      detectedLocalRuntimes: [],
      detectedEnvKeys: [],
      checklist: { modelReady: true, hasFirstChat: false, hasProject: false, hasMcpOrCustomAgent: false },
      localNodeOnly: true,
      presets: [],
    },
    hasThreads: false,
    hasProjects: false,
    hasToolsOrCustomAgents: false,
    collapsed: false,
    dismissed: false,
    onToggleCollapse: () => {},
    onDismiss: () => {},
    onOpenWizard: () => {},
    onTryFirstPrompt: () => {},
    onOpenAttachProject: () => {},
    onOpenMcpSetup: () => {},
    onStartTour: () => {},
    onEnableWebSearch: async () => {
      webSearchCalls += 1;
      return {
        ok: true,
        serverId: 'duckduckgo',
        messageZh: '已一键启用免 Key 联网搜索（DuckDuckGo MCP）。',
      };
    },
    onWebSearchEnabled: () => {
      notifiedRefresh += 1;
    },
  });
  assert.ok(cl.query('[data-enable-keyless-web-search]'), 'Step 4 renders 1-click keyless web search button');
  cl.click('[data-enable-keyless-web-search]');
  await new Promise((r) => setTimeout(r, 15));
  cl.rerender();
  assert.equal(webSearchCalls, 1);
  assert.equal(notifiedRefresh, 1);
  assert.ok(cl.query('[data-web-search-status]'));
  assert.ok(cl.text().includes('DuckDuckGo'));
  cl.unmount();
});
