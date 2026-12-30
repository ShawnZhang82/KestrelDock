import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { resolveRuntimeModeToEdition } from '../../dispatcher/core/edition-profile.js';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadPureTsModule(relativePath: string): Record<string, any> {
  const filename = path.resolve(ROOT, relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  new vm.Script(output, { filename }).runInContext(vm.createContext({ module: mod, exports: mod.exports }));
  return mod.exports;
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

test('UI wiring: two-tier AgentConfigForm, SettingsWorkbench tiers, First-Run Banner, and built-in restore defaults', () => {
  const basic = read('web/src/features/agents/BasicConfigSection.tsx');
  assert.ok(basic.includes('data-agent-scene-templates'), 'BasicConfigSection renders quick scene templates for new assistants');
  assert.ok(basic.includes('data-permission-profile-option'), 'BasicConfigSection renders visual permission tier cards');
  assert.ok(basic.includes('data-local-only-toggle'), 'BasicConfigSection renders simplified local-only privacy toggle');
  assert.ok(basic.includes('<details class="advanced-config-disclosure" data-agent-basic-advanced>'), 'BasicConfigSection collapses advanced system settings by default');

  const persona = read('web/src/features/agents/PersonaConfigSection.tsx');
  assert.ok(persona.includes('<details class="advanced-config-disclosure" data-agent-persona-advanced>'), 'PersonaConfigSection collapses fine-tuning & builtin tool subset by default');

  const form = read('web/src/features/agents/AgentConfigForm.tsx');
  assert.ok(form.includes('data-restore-agent-default'), 'AgentConfigForm exposes one-click restore defaults for system assistants');

  const settings = read('web/src/features/settings/SettingsWorkbench.tsx');
  assert.ok(settings.includes('data-settings-tier-switcher'), 'SettingsWorkbench renders Basic vs Advanced tier switcher');
  assert.ok(settings.includes('tier="basic"') && settings.includes('tier="advanced"'), 'SettingsWorkbench splits ModelsSettingsPanel across Basic and Advanced tiers');
  assert.ok(settings.includes('<RolesPanel'), 'SettingsWorkbench hosts Role Blueprints under Advanced settings');

  const agentsWb = read('web/src/features/agents/AgentsWorkbench.tsx');
  assert.ok(agentsWb.includes('data-open-role-blueprints'), 'AgentsWorkbench provides lightweight jump link to Role Blueprints');

  const stage = read('web/src/components/ConversationStage.tsx');
  assert.ok(stage.includes('data-first-run-model-banner'), 'ConversationStage renders First-Run model readiness banner');

  const app = read('web/src/App.tsx');
  assert.ok(app.includes('data-ui-mode-switcher'), 'App renders Simple/Pro UI mode switcher in rail footer');
  assert.ok(app.includes('data-topbar-ui-mode'), 'App renders quick UI mode toggle in topbar');
  assert.ok(settings.includes('data-settings-unlock-pro'), 'SettingsWorkbench offers one-click Pro unlock in Simple mode');
  assert.ok(agentsWb.includes('data-agents-unlock-pro'), 'AgentsWorkbench offers one-click Pro unlock in Simple mode');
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

  const cliSrc = read('dispatcher/cli/index.ts');
  assert.ok(cliSrc.includes('--mode <full|edge>'), 'CLI help documents kdk serve --mode <full|edge>');
  assert.ok(cliSrc.includes('resolveRuntimeModeToEdition'), 'CLI serve wires --mode to runtime edition profile');
});
