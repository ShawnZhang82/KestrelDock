import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../dispatcher/core/config.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { createRuntimeDelegationHook } from '../../dispatcher/core/dispatcher/delegation-runtime.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const cfg = loadConfig({ projectRoot: PROJECT_ROOT });

function makeEnv() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-precheck-'));
  const roles = RoleRegistry.load(PROJECT_ROOT, cfg.paths.rolesRegistry, {
    userRolesDir: path.join(tmp, 'user-roles'),
  });
  let proposalCount = 0;
  let dispatchCount = 0;
  const entry = {
    id: 'builtin:general/tool_runner',
    version: '1.0.0',
    owner: 'test',
    role: 'general/tool_runner',
    enabled: true,
    description: 'tool runner',
    compatibility: { platforms: [], architectures: [] },
    chat_exposure: 'subagent',
    source: 'builtin_role',
    role_enabled: true,
    compatible: true,
    compatibility_reason: null,
    effective_enabled: true,
  };
  const { hook } = createRuntimeDelegationHook({
    runId: 'run_parent_test',
    agentRegistry: {
      getAgent: (id: string) => (id === entry.id ? entry as never : undefined),
      listAgents: () => [entry] as never,
    },
    roleRegistry: roles,
    stateStore: { getTask: () => undefined, listChildTasks: () => [] } as never,
    mode: 'subagents_only',
    parentDataPolicy: 'local_only',
    subagentPolicy: 'auto_all',
    threadId: 'chat_test',
    createProposal: () => {
      proposalCount += 1;
      return { proposalId: `sp_${proposalCount}` };
    },
    dispatchChildTaskFn: async () => {
      dispatchCount += 1;
      return { run_id: `child_${dispatchCount}`, status: 'succeeded', summary: 'ok' };
    },
  });
  return {
    hook,
    counts: () => ({ proposalCount, dispatchCount }),
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

test('delegateSubtask rejects tool_runner fs_write without content before proposal or dispatch', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const res = await env.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '帮我做一个html',
    inputs: { tool: 'fs_write', tool_args: { path: 'pelican-biking.html' } },
  });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'invalid_tool_args');
  assert.match(res.errorMessage ?? '', /propose_file_write/);
  assert.deepEqual(env.counts(), { proposalCount: 0, dispatchCount: 0 });
});

test('delegateSubtask allows tool_runner fs_write with complete content', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const res = await env.hook.delegateSubtask({
    targetAgentId: 'builtin:general/tool_runner',
    task: '写一个html文件',
    inputs: { tool: 'fs_write', tool_args: { path: 'pelican-biking.html', content: '<html></html>' } },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(env.counts(), { proposalCount: 0, dispatchCount: 1 });
});

test('tool_runner role description and delegate_subtask schema state zero-model contract', () => {
  const roleYaml = fs.readFileSync(path.join(PROJECT_ROOT, 'roles/general/tool_runner/role.yaml'), 'utf8');
  assert.match(roleYaml, /does not read task/);
  assert.match(roleYaml, /tool_args\.content/);
  const gaSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'dispatcher/adapters/generic-agent.ts'), 'utf8');
  assert.match(gaSrc, /tool_worker Roles \(e\.g\. general\/tool_runner\) are zero-model executors/);
  assert.match(gaSrc, /use propose_file_write\./);
});
