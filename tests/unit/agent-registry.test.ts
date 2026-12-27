import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { AgentRegistry, AgentDefinitionSchema } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const config = loadConfig({ projectRoot: PROJECT_ROOT });
const baseRoles = RoleRegistry.load(PROJECT_ROOT, config.paths.rolesRegistry, {
  userRolesDir: path.join(os.tmpdir(), 'kestreldock-agent-registry-empty-roles'),
});
const canonicalRole = baseRoles.requireEnabled('tool_runner');
const temporaryRoots: string[] = [];

async function fixture(options: { disabledRole?: boolean; platform?: NodeJS.Platform; architecture?: string } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-agent-registry-'));
  temporaryRoots.push(dir);
  const userRolesDir = path.join(dir, 'roles');
  await fsp.mkdir(userRolesDir, { recursive: true });
  const roles = options.disabledRole
    ? new RoleRegistry(
        new Map([[canonicalRole.id, { ...canonicalRole, enabled: false, groupEnabled: true }]]),
        new Map(),
        'agent-registry-test',
      )
    : baseRoles;
  const file = path.join(dir, 'agents.yaml');
  const registry = new AgentRegistry(roles, file, {
    platform: options.platform ?? 'linux',
    architecture: options.architecture ?? 'x64',
  });
  return { dir, file, registry, roles };
}

function agentInput(id = 'research_assistant', overrides: Record<string, unknown> = {}) {
  return {
    id,
    version: '1.2.3',
    owner: 'research-team',
    role: canonicalRole.id,
    enabled: true,
    description: 'Research-oriented logical agent',
    compatibility: { platforms: ['linux'], architectures: ['x64'] },
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

describe('P11.1 versioned Agent registry', () => {
  it('derives built-in Agent identities from canonical roles without duplicating execution policy', async () => {
    const { registry } = await fixture();
    const agents = registry.listAgents();
    assert.equal(agents.length, baseRoles.listAll().length + (baseRoles.get('general/researcher') ? 1 : 0));
    const builtIn = registry.getAgent(`builtin:${canonicalRole.id}`);
    assert.ok(builtIn);
    assert.equal(builtIn.source, 'builtin_role');
    assert.equal(builtIn.role, canonicalRole.id);
    assert.equal(builtIn.owner, 'kestreldock');
    assert.equal(builtIn.effective_enabled, true);
    assert.ok(!('tools' in builtIn));
    assert.ok(!('permission_tier' in builtIn));
  });

  it('registers a versioned local Agent atomically and derives its effective role state', async () => {
    const { file, registry } = await fixture();
    const registered = registry.registerAgent(agentInput());
    assert.equal(registered.id, 'research_assistant');
    assert.equal(registered.version, '1.2.3');
    assert.equal(registered.source, 'local_registry');
    assert.equal(registered.effective_enabled, true);
    assert.equal(registry.getAgent('research_assistant')?.role, canonicalRole.id);
    assert.equal(fs.existsSync(file), true);
    const persisted = fs.readFileSync(file, 'utf8');
    assert.ok(persisted.includes('version: 1'));
    for (const forbidden of ['tools:', 'permission_tier:', 'backend:', 'capabilities:', 'data_policy:', 'write_access:']) {
      assert.ok(!persisted.includes(forbidden), `agent file must not contain ${forbidden}`);
    }
    assert.deepEqual(registry.listAgents({ enabledOnly: true }).map((entry) => entry.id).includes('research_assistant'), true);
    registered.enabled = false;
    registered.compatibility.platforms.push('darwin');
    assert.equal(registry.getAgent('research_assistant')?.enabled, true);
    assert.deepEqual(registry.getAgent('research_assistant')?.compatibility.platforms, ['linux']);
  });

  it('strictly rejects execution grants or unknown metadata fields', () => {
    for (const key of ['tools', 'permission_tier', 'backend', 'capabilities', 'data_policy', 'write_access', 'arbitrary_grant']) {
      assert.throws(() => AgentDefinitionSchema.parse({ ...agentInput(), [key]: key === 'tools' ? ['shell_exec'] : 'admin' }));
    }
    assert.throws(() => AgentDefinitionSchema.parse({ ...agentInput(), compatibility: { platforms: ['plan9'], architectures: [] } }));
  });

  it('rejects unknown or non-canonical roles and invalid identity metadata', async () => {
    const { registry } = await fixture();
    assert.throws(() => registry.registerAgent(agentInput('unknown_role_agent', { role: 'unknown/tool_runner' })), /unknown canonical role/);
    assert.throws(() => registry.registerAgent(agentInput('bad_agent', { version: 'v1' })));
    assert.throws(() => registry.registerAgent(agentInput('bad_prerelease', { version: '1.0.0-01' })));
    assert.throws(() => registry.registerAgent(agentInput('short_role', { role: 'tool_runner' })));
    assert.equal(AgentDefinitionSchema.parse(agentInput('semver_agent', { version: '1.0.0-beta.1+build.7' })).version, '1.0.0-beta.1+build.7');
    assert.throws(() => registry.registerAgent(agentInput('BadAgent')));
    assert.throws(() => registry.registerAgent(agentInput('no_owner', { owner: ' ' })));
  });

  it('turns off an Agent whenever its referenced Role is disabled', async () => {
    const { registry } = await fixture({ disabledRole: true });
    const registered = registry.registerAgent(agentInput('disabled_role_agent'));
    assert.equal(registered.enabled, true);
    assert.equal(registered.role_enabled, false);
    assert.equal(registered.effective_enabled, false);
    assert.equal(registry.listAgents({ enabledOnly: true }).some((entry) => entry.id === registered.id), false);
  });

  it('fails closed on platform or architecture incompatibility', async () => {
    const { registry } = await fixture({ platform: 'darwin', architecture: 'arm64' });
    const registered = registry.registerAgent(agentInput('linux_x64_agent'));
    assert.equal(registered.compatible, false);
    assert.equal(registered.compatibility_reason, 'unsupported_platform:darwin');
    assert.equal(registered.effective_enabled, false);
    assert.equal(registry.listAgents({ enabledOnly: true }).some((entry) => entry.id === registered.id), false);
  });

  it('reserves the built-in namespace and rejects duplicate Agent IDs', async () => {
    const { registry } = await fixture();
    assert.throws(() => registry.registerAgent(agentInput(`builtin:${canonicalRole.id}`)), /reserved namespace/);
    assert.throws(() => registry.registerAgent(agentInput(`role:${canonicalRole.id}`)), /reserved namespace/);
    registry.registerAgent(agentInput('unique_agent'));
    assert.throws(() => registry.registerAgent(agentInput('unique_agent')), /already exists/);
  });

  it('rejects symlinked or malformed local registry files instead of following or ignoring them', async (t) => {
    const { dir, file, registry } = await fixture();
    const external = path.join(dir, 'external.yaml');
    await fsp.symlink(path.join(dir, 'missing-target.yaml'), file).catch((error: NodeJS.ErrnoException) => {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code ?? '')) t.skip('symlink creation requires Windows Developer Mode or elevated privilege');
      else throw error;
    });
    assert.throws(() => registry.reload(), /regular non-symlink file/);
    await fsp.rm(file, { force: true });

    await fsp.writeFile(external, 'version: 1\nagents: {}\n', 'utf8');
    await fsp.symlink(external, file).catch((error: NodeJS.ErrnoException) => {
      if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code ?? '')) t.skip('symlink creation requires Windows Developer Mode or elevated privilege');
      else throw error;
    });
    if (fs.existsSync(file)) assert.throws(() => registry.reload(), /regular non-symlink file/);

    await fsp.rm(file, { force: true });
    registry.registerAgent(agentInput('stale_cache_agent'));
    await fsp.writeFile(file, 'version: [malformed\nagents: {}\n', 'utf8');
    assert.throws(() => registry.reload());
    assert.equal(registry.getAgent('stale_cache_agent'), undefined);
    assert.equal(registry.listAgents().length, 0, 'a malformed registry must not leave stale Agent entries visible');
  });
});

describe('P11.6 Agent releases and staged rollout', () => {
  it('reads legacy v1 files without rewriting them until the first version mutation', async () => {
    const { file, roles } = await fixture();
    const definition = agentInput('legacy_agent');
    await fsp.writeFile(file, `version: 1\nagents:\n  legacy_agent:\n    id: legacy_agent\n    version: 1.2.3\n    owner: research-team\n    role: ${canonicalRole.id}\n    enabled: true\n    description: legacy\n    compatibility:\n      platforms: [linux]\n      architectures: [x64]\n`, 'utf8');
    const registry = new AgentRegistry(roles, file, { platform: 'linux', architecture: 'x64' });
    assert.equal(registry.getAgent('legacy_agent')?.version, '1.2.3');
    assert.equal(registry.listAgentVersions('legacy_agent').length, 1);
    assert.match(fs.readFileSync(file, 'utf8'), /^version: 1/m);
    registry.registerAgentVersion('legacy_agent', { ...definition, version: '1.3.0' });
    assert.match(fs.readFileSync(file, 'utf8'), /^version: 2/m);
    assert.equal(registry.listAgentVersions('legacy_agent').length, 2);
  });

  it('stores immutable releases and keeps the active version unchanged when registering a candidate', async () => {
    const { registry } = await fixture();
    registry.registerAgent(agentInput('versioned_agent', { version: '1.2.3' }));
    const candidate = registry.registerAgentVersion('versioned_agent', agentInput('versioned_agent', {
      version: '1.3.0',
      role: 'coding/scout',
      description: 'Candidate release',
    }));
    assert.equal(registry.getAgent('versioned_agent')?.version, '1.2.3');
    assert.equal(registry.getAgentVersion('versioned_agent', '1.2.3')?.role, canonicalRole.id);
    assert.equal(candidate.version, '1.3.0');
    assert.equal(candidate.role, 'coding/scout');
    assert.throws(() => registry.registerAgentVersion('versioned_agent', agentInput('versioned_agent', { version: '1.2.3' })), /immutable/);
    assert.throws(() => registry.registerAgentVersion('versioned_agent', agentInput('versioned_agent', { version: '1.4.0', owner: 'another-team' })), /owner is immutable/);
  });

  it('activates a release and rolls back to the previous version only with a reason', async () => {
    const { registry } = await fixture();
    registry.registerAgent(agentInput('rollback_agent', { version: '1.0.0' }));
    registry.registerAgentVersion('rollback_agent', agentInput('rollback_agent', { version: '1.1.0', role: 'coding/scout' }));
    assert.throws(() => registry.activateAgentVersion('rollback_agent', '1.1.0', { reason: '' }), /reason/);
    registry.activateAgentVersion('rollback_agent', '1.1.0', { reason: 'promote tested release' });
    assert.equal(registry.getAgent('rollback_agent')?.version, '1.1.0');
    registry.activateAgentVersion('rollback_agent', '1.0.0', { reason: 'rollback after regression' });
    assert.equal(registry.getAgent('rollback_agent')?.version, '1.0.0');
    assert.equal(registry.getAgent('rollback_agent')?.rollout_candidate, false);
  });

  it('uses stable percentage assignment keyed by trusted correlation identity', async () => {
    const { registry } = await fixture();
    registry.registerAgent(agentInput('canary_agent', { version: '1.0.0' }));
    registry.registerAgentVersion('canary_agent', agentInput('canary_agent', { version: '1.1.0', role: 'coding/scout' }));
    assert.throws(() => registry.setAgentRolloutPolicy('canary_agent', {
      strategy: 'percentage', candidate_version: '1.1.0', percentage: 50, salt: 'caller-controlled-salt',
    }), /managed by the server/);
    registry.setAgentRolloutPolicy('canary_agent', {
      strategy: 'percentage', candidate_version: '1.1.0', percentage: 100,
    });
    const first = registry.resolveAgentForDispatch('canary_agent', { assignmentKey: 'correlation-fixed-001' });
    const retry = registry.resolveAgentForDispatch('canary_agent', { assignmentKey: 'correlation-fixed-001' });
    assert.equal(first?.version, '1.1.0');
    assert.equal(retry?.version, first?.version);
    assert.equal(first?.rollout_candidate, true);
    assert.equal(registry.getAgent('canary_agent')?.version, '1.0.0', 'active pointer is not changed by rollout assignment');
    registry.setAgentRolloutPolicy('canary_agent', {
      strategy: 'percentage', candidate_version: '1.1.0', percentage: 0,
    });
    assert.equal(registry.resolveAgentForDispatch('canary_agent', { assignmentKey: 'correlation-fixed-001' })?.version, '1.0.0');
  });

  it('supports allowlist rollout using trusted initiator identity only', async () => {
    const { registry } = await fixture();
    registry.registerAgent(agentInput('allowlist_agent', { version: '1.0.0' }));
    registry.registerAgentVersion('allowlist_agent', agentInput('allowlist_agent', { version: '2.0.0' }));
    registry.setAgentRolloutPolicy('allowlist_agent', {
      strategy: 'allowlist', candidate_version: '2.0.0', initiator_ids: ['qa-team', 'operator-7'],
    });
    assert.equal(registry.resolveAgentForDispatch('allowlist_agent', { initiatorId: 'qa-team' })?.version, '2.0.0');
    assert.equal(registry.resolveAgentForDispatch('allowlist_agent', { initiatorId: 'unknown' })?.version, '1.0.0');
    assert.equal(registry.resolveAgentForDispatch('allowlist_agent', {})?.version, '1.0.0');
  });

  it('deprecates inactive releases, prevents new selection, and requires explicit deprecated activation', async () => {
    const { registry } = await fixture();
    registry.registerAgent(agentInput('deprecation_agent', { version: '1.0.0' }));
    registry.registerAgentVersion('deprecation_agent', agentInput('deprecation_agent', { version: '1.1.0' }));
    assert.throws(() => registry.deprecateAgentVersion('deprecation_agent', '1.0.0', 'old release'), /Activate another/);
    registry.activateAgentVersion('deprecation_agent', '1.1.0', { reason: 'promote new release' });
    registry.deprecateAgentVersion('deprecation_agent', '1.0.0', 'security issue fixed in 1.1.0');
    assert.equal(registry.getAgentVersion('deprecation_agent', '1.0.0')?.effective_enabled, false);
    assert.throws(() => registry.setAgentRolloutPolicy('deprecation_agent', {
      strategy: 'percentage', candidate_version: '1.0.0', percentage: 5,
    }), /Rollout candidate/);
    assert.throws(() => registry.activateAgentVersion('deprecation_agent', '1.0.0', { reason: 'rollback', allowDeprecated: false }), /Deprecated/);
    registry.activateAgentVersion('deprecation_agent', '1.0.0', { reason: 'emergency rollback', allowDeprecated: true });
    assert.equal(registry.getAgent('deprecation_agent')?.version, '1.0.0');
  });

  it('keeps built-in role-derived Agent aliases immutable at version 1.0.0', async () => {
    const { registry } = await fixture();
    const id = `builtin:${canonicalRole.id}`;
    assert.equal(registry.getAgentVersion(id, '1.0.0')?.version, '1.0.0');
    assert.equal(registry.getAgentVersion(id, '2.0.0'), undefined);
    assert.throws(() => registry.registerAgentVersion(id, agentInput(id, { version: '2.0.0' })));
    assert.throws(() => registry.setAgentRolloutPolicy(id, null), /Unknown custom Agent/);
  });

  it('fails closed on a malformed v2 active-version pointer and clears cached entries', async () => {
    const { file, registry } = await fixture();
    registry.registerAgent(agentInput('broken_v2_agent'));
    await fsp.writeFile(file, 'version: 2\nagents:\n  broken_v2_agent:\n    active_version: 9.9.9\n    releases: {}\n    rollout: null\n', 'utf8');
    assert.throws(() => registry.reload());
    assert.equal(registry.getAgent('broken_v2_agent'), undefined);
    assert.equal(registry.listAgents().length, 0);
  });
});
