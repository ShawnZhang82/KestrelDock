import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { AgentDefinitionSchema, AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';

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

test('listAgentVersions exposes owner and deprecation_note and rollout policy lookup works', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p3-vermeta-'));
  try {
    const base = loadConfig({ projectRoot: process.cwd() });
    const roles = RoleRegistry.load(process.cwd(), base.paths.rolesRegistry, { userRolesDir: path.join(tmp, 'user-roles') });
    const registry = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'), { overlaysPath: path.join(tmp, 'agent-overlays.yaml') });
    registry.upsertAgent({ id: 'ver_meta_a', role: 'general/researcher', version: '1.0.0', owner: 'team-owner' });
    registry.registerAgentVersion('ver_meta_a', { id: 'ver_meta_a', role: 'general/researcher', version: '1.2.0', owner: 'team-owner' });
    registry.setAgentRolloutPolicy('ver_meta_a', { strategy: 'percentage', candidate_version: '1.2.0', percentage: 25 });
    const policy = registry.getAgentRolloutPolicy('ver_meta_a');
    assert.equal(policy?.strategy, 'percentage');
    assert.equal(policy && 'candidate_version' in policy ? policy.candidate_version : '', '1.2.0');
    assert.equal(typeof (policy && 'salt' in policy ? policy.salt : undefined), 'string');

    registry.registerAgentVersion('ver_meta_a', { id: 'ver_meta_a', role: 'general/researcher', version: '1.1.0', owner: 'team-owner' });
    registry.deprecateAgentVersion('ver_meta_a', '1.1.0', 'known regression in 1.1.0');

    const versions = registry.listAgentVersions('ver_meta_a');
    const v11 = versions.find((v) => v.version === '1.1.0');
    const v10 = versions.find((v) => v.version === '1.0.0');
    assert.equal(v11?.owner, 'team-owner');
    assert.equal(v11?.deprecation_note, 'known regression in 1.1.0');
    assert.equal(v10?.active, true);
    assert.equal(v10?.owner, 'team-owner');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
