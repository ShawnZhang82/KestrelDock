import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveRuntimeModeToEdition } from '../../dispatcher/core/edition-profile.js';
import { createWebModuleLoader } from '../helpers/web-test-harness.js';

function loadPureTsModule(relativePath: string): Record<string, any> {
  return createWebModuleLoader().load(relativePath);
}

test('buildQuickDefaultModelBindings fills unbound slots by default and preserves custom slots unless overwriteExisting is true', () => {
  const m = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const existing = {
    coding_deep: { backend: 'custom_bk', model_id: 'deep-model', reasoning_mode: 'high' },
  };
  const keepCustom = m.buildQuickDefaultModelBindings(existing, 'openai', 'gpt-4o', {
    overwriteExisting: false,
    allowCloudForBuiltinRoles: true,
  });
  assert.equal(keepCustom.payload.allow_cloud_for_builtin_roles, true);
  assert.equal(keepCustom.payload.capability_bindings.coding_deep.backend, 'custom_bk');
  assert.equal(keepCustom.payload.capability_bindings.coding_deep.model_id, 'deep-model');
  assert.equal(keepCustom.payload.capability_bindings.general_research.backend, 'openai');
  assert.equal(keepCustom.payload.capability_bindings.general_research.model_id, 'gpt-4o');
  assert.equal(keepCustom.payload.capability_bindings.coding_fast.backend, 'openai');
  assert.ok(Array.from(keepCustom.preservedSlots).includes('coding_deep'));
  assert.ok(Array.from(keepCustom.updatedSlots).includes('general_research'));

  const overwriteAll = m.buildQuickDefaultModelBindings(existing, 'deepseek', 'deepseek-chat', {
    overwriteExisting: true,
    allowCloudForBuiltinRoles: true,
  });
  assert.equal(overwriteAll.payload.capability_bindings.coding_deep.backend, 'deepseek');
  assert.equal(overwriteAll.payload.capability_bindings.coding_deep.model_id, 'deepseek-chat');
  assert.equal(overwriteAll.preservedSlots.length, 0);
});

test('computeModelReadiness distinguishes no_backend, no_binding, cloud key missing, and ready states', () => {
  const m = loadPureTsModule('web/src/features/settings/models/backend-form-model.ts');
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));

  assert.deepEqual(clone(m.computeModelReadiness([], {})), {
    ready: false,
    configuredBackendsCount: 0,
    boundSlotsCount: 0,
    reason: 'no_backend',
  });

  // Cloud backend with no key is not usable
  assert.equal(
    m.computeModelReadiness([{ name: 'openai', base_url: 'https://api.openai.com/v1', is_local: false }], {}).reason,
    'no_backend',
  );

  // Local backend with URL but no bound slot => no_binding
  assert.deepEqual(
    clone(m.computeModelReadiness([{ name: 'local', base_url: 'http://127.0.0.1:8080/v1', is_local: true }], {})),
    { ready: false, configuredBackendsCount: 1, boundSlotsCount: 0, reason: 'no_binding' },
  );

  // Cloud backend with key + at least 1 bound slot => ready
  assert.deepEqual(
    clone(m.computeModelReadiness(
      [{ name: 'openai', base_url: 'https://api.openai.com/v1', is_local: false, api_key_masked: 'sk-***' }],
      { general_research: { backend: 'openai', model_id: 'gpt-4o' } },
    )),
    { ready: true, configuredBackendsCount: 1, boundSlotsCount: 1 },
  );
});

test('hash-route supports new two-tier settings tabs (routing and roles) while keeping existing routes intact', () => {
  const hr = loadPureTsModule('web/src/lib/hash-route.ts');
  const clone = (v: unknown) => JSON.parse(JSON.stringify(v));

  assert.deepEqual(clone(hr.parseHashRoute('#/settings/routing')), { workbench: 'settings', subTab: 'routing', threadId: null });
  assert.deepEqual(clone(hr.parseHashRoute('#/settings/roles')), { workbench: 'settings', subTab: 'roles', threadId: null });
  assert.equal(hr.formatHashRoute({ workbench: 'settings', subTab: 'routing' }), '#/settings/routing');
  assert.equal(hr.formatHashRoute({ workbench: 'settings', subTab: 'roles' }), '#/settings/roles');
});

test('UI behavioral contracts: SettingsWorkbench tiers, AgentsWorkbench Simple/Pro modes, and First-Run Banner rendering', () => {
  const loader = createWebModuleLoader({
    mocks: {
      'lib/api': {
        api: {
          getBackends: async () => ({ backends: [], capability_bindings: {} }),
          getWorkers: async () => ({ workers: [] }),
          getMcpServers: async () => ({ servers: [], presets: [] }),
        },
        artifactDownloadUrl: (id: string, name: string) => `/api/tasks/${id}/artifacts/${name}`,
      },
      GlobalFeedbackHost: { confirmAction: async () => true, showToast: () => {} },
    },
  });

  // 1. SettingsWorkbench: Simple Mode shows only Basic tabs + Pro unlock; Pro Mode renders tier switcher & Advanced tabs
  const { SettingsWorkbench } = loader.load('web/src/features/settings/SettingsWorkbench.tsx');
  let proUnlocked = false;
  const settings = loader.mount(SettingsWorkbench, {
    lang: 'zh',
    mcpServers: [],
    agents: [],
    roleGroups: [],
    skills: [],
    uiMode: 'simple',
    onEnableProMode: () => { proUnlocked = true; },
    onRefresh: () => {},
  });
  assert.equal(settings.queryAll('[role="tab"]').length, 2, 'Simple Mode shows 2 Basic tabs (models, mcp)');
  assert.ok(settings.query('[data-settings-unlock-pro]'), 'Simple Mode offers Pro unlock button');
  settings.click('[data-settings-unlock-pro]');
  assert.equal(proUnlocked, true);

  settings.rerender({
    lang: 'zh',
    mcpServers: [],
    agents: [],
    roleGroups: [],
    skills: [],
    uiMode: 'pro',
    onRefresh: () => {},
  });
  assert.ok(settings.query('[data-settings-tier-switcher]'), 'Pro Mode renders Basic/Advanced tier switcher');
  settings.click('[data-settings-tier="advanced"]');
  assert.equal(settings.queryAll('[role="tab"]').length, 3, 'Advanced tier shows 3 tabs (routing, workers, roles)');
  settings.unmount();

  // 2. AgentsWorkbench: Simple Mode shows 3 tabs + unlock; Pro Mode shows 5 tabs + Role Blueprints jump link
  const { AgentsWorkbench } = loader.load('web/src/features/agents/AgentsWorkbench.tsx');
  const agentsWb = loader.mount(AgentsWorkbench, {
    lang: 'zh',
    uiMode: 'simple',
    agents: [{ id: 'general-assistant', chat_exposure: 'assistant', effective_enabled: true }],
    teams: [],
    workflows: [],
    roleGroups: [{ id: 'coding', roles: [{ id: 'coding/scout' }] }],
    skills: [],
    mcpServers: [],
    schedules: [],
    onChatWithAgent: () => {},
    onRefresh: () => {},
    onEnableProMode: () => {},
    onOpenRoleBlueprints: () => {},
  });
  assert.equal(agentsWb.queryAll('[role="tab"]').length, 3, 'Simple Mode hides Subagents/Ops tabs');
  assert.ok(agentsWb.query('[data-agents-unlock-pro]'));
  agentsWb.rerender({
    lang: 'zh',
    uiMode: 'pro',
    agents: [{ id: 'general-assistant', chat_exposure: 'assistant', effective_enabled: true }],
    teams: [],
    workflows: [],
    roleGroups: [{ id: 'coding', roles: [{ id: 'coding/scout' }] }],
    skills: [],
    mcpServers: [],
    schedules: [],
    onChatWithAgent: () => {},
    onRefresh: () => {},
    onOpenRoleBlueprints: () => {},
  });
  assert.equal(agentsWb.queryAll('[role="tab"]').length, 5, 'Pro Mode reveals Subagents and Runs & Quality tabs');
  assert.ok(agentsWb.query('[data-open-role-blueprints]'));
  agentsWb.unmount();

  // 3. ConversationStage: First-Run model banner renders when not ready and disappears when ready
  const { ConversationStage } = loader.load('web/src/components/ConversationStage.tsx');
  const stage = loader.mount(ConversationStage, {
    lang: 'zh',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    messages: [],
    pendingApprovals: [],
    pendingWriterTasks: [],
    recentRuns: [],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    sendError: null,
    modelReadiness: { ready: false, reason: 'no_backend' },
    onOpenModelSetup: () => {},
    onOpenSetupWizard: () => {},
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmitOmni: () => {},
    onInspectRun: () => {},
    onInspectRunById: () => {},
    onInspectWriter: () => {},
    onPreviewArtifact: () => {},
    onOpenInbox: () => {},
    onSwitchWorkbench: () => {},
    composerMode: 'agent',
    onComposerModeChange: () => {},
    selectedTeamId: '',
    onSelectTeam: () => {},
    arenaTeamIds: [],
    onArenaTeamIdsChange: () => {},
  });
  assert.ok(stage.query('[data-first-run-model-banner]'), 'renders First-Run banner when model not ready');
  stage.rerender({
    lang: 'zh',
    agents: [{ id: 'general-assistant', name: '通用助手', effective_enabled: true }],
    teams: [],
    workflows: [],
    projects: [],
    nodes: [{ id: 'local' }],
    messages: [],
    pendingApprovals: [],
    pendingWriterTasks: [],
    recentRuns: [],
    selectedAgentId: 'general-assistant',
    selectedNodeId: 'auto',
    sending: false,
    sendError: null,
    modelReadiness: { ready: true },
    onSelectAgent: () => {},
    onSelectNode: () => {},
    onSubmitOmni: () => {},
    onInspectRun: () => {},
    onInspectRunById: () => {},
    onInspectWriter: () => {},
    onPreviewArtifact: () => {},
    onOpenInbox: () => {},
    onSwitchWorkbench: () => {},
    composerMode: 'agent',
    onComposerModeChange: () => {},
    selectedTeamId: '',
    onSelectTeam: () => {},
    arenaTeamIds: [],
    onArenaTeamIdsChange: () => {},
  });
  assert.equal(stage.query('[data-first-run-model-banner]'), null, 'hides First-Run banner once model is ready');
  stage.unmount();
});

test('P47 Simple/Pro UI mode model and CLI --mode edge runtime mapping work cleanly', () => {
  const uiMode = loadPureTsModule('web/src/lib/ui-mode.ts');
  assert.deepEqual(Array.from(uiMode.visibleWorkbenchesForUiMode('simple')), ['agents', 'workflows', 'settings']);
  assert.deepEqual(Array.from(uiMode.visibleWorkbenchesForUiMode('pro')), ['work', 'workflows', 'agents', 'fleet', 'settings']);
  assert.equal(uiMode.shouldAutoElevateUiModeForHash({ workbench: 'chat', subTab: null, threadId: null }), false);
  assert.equal(uiMode.shouldAutoElevateUiModeForHash({ workbench: 'settings', subTab: 'models', threadId: null }), false);
  assert.equal(uiMode.shouldAutoElevateUiModeForHash({ workbench: 'settings', subTab: 'roles', threadId: null }), true);
  assert.equal(uiMode.shouldAutoElevateUiModeForHash({ workbench: 'fleet', subTab: 'nodes', threadId: null }), true);
  assert.equal(uiMode.shouldAutoElevateUiModeForHash({ workbench: 'work', subTab: 'tasks', threadId: null }), true);

  assert.equal(resolveRuntimeModeToEdition(undefined), null);
  assert.equal(resolveRuntimeModeToEdition(''), null);
  assert.equal(resolveRuntimeModeToEdition('edge'), 'lite');
  assert.equal(resolveRuntimeModeToEdition('EDGE'), 'lite');
  assert.equal(resolveRuntimeModeToEdition('full'), 'pro');
  assert.throws(() => resolveRuntimeModeToEdition('bogus'), /Invalid --mode/);

  const cliSrc = fs.readFileSync(path.resolve(process.cwd(), 'dispatcher/cli/index.ts'), 'utf8');
  assert.ok(cliSrc.includes('--mode <full|edge>'), 'CLI help documents kdk serve --mode <full|edge>');
  assert.ok(cliSrc.includes('resolveRuntimeModeToEdition'), 'CLI serve wires --mode to runtime edition profile');
});
