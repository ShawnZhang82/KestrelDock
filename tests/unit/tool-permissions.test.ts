import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runDeterministicTool } from '../../dispatcher/adapters/tool-worker.js';
import { hasExtendedWorkspaceTools } from '../../dispatcher/adapters/workspace-tools.js';
import { loadConfig } from '../../dispatcher/core/config.js';
import {
  assertShellCommandPermission,
  assertToolPermission,
  assertWorkspaceAllowed,
  DETERMINISTIC_TOOL_PERMISSIONS,
  PolicyViolationError,
  TOOL_PERMISSION_LEVELS,
  validateDispatchRequest,
} from '../../dispatcher/core/policy.js';
import { GatewayAuthStore } from '../../dispatcher/core/remote-server.js';
import { RoleEntrySchema, RoleRegistry } from '../../dispatcher/core/registry.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';
import type { PermissionTier } from '../../dispatcher/core/types.js';

const PROJECT_ROOT = path.resolve(process.cwd());
const config = loadConfig({ projectRoot: PROJECT_ROOT });
const registry = RoleRegistry.load(PROJECT_ROOT, config.paths.rolesRegistry, {
  userRolesDir: path.join(os.tmpdir(), 'kestreldock-permission-test-empty-roles'),
});
const toolRunner = registry.requireEnabled('tool_runner');

function roleAt(tier: PermissionTier, tools = ['fs_write', 'shell_exec', 'office_create_docx']) {
  return { ...toolRunner, permission_tier: tier, tools };
}

function expectPolicyCode(code: string) {
  return (error: unknown) => error instanceof PolicyViolationError && error.code === code;
}

describe('P10.2 permission tiers', () => {
  it('uses a monotonic read < write < execute < deploy < admin hierarchy', () => {
    assert.deepEqual(TOOL_PERMISSION_LEVELS, { read: 0, write: 1, execute: 2, deploy: 3, admin: 4 });
    assert.ok(TOOL_PERMISSION_LEVELS.read < TOOL_PERMISSION_LEVELS.write);
    assert.ok(TOOL_PERMISSION_LEVELS.write < TOOL_PERMISSION_LEVELS.execute);
    assert.ok(TOOL_PERMISSION_LEVELS.execute < TOOL_PERMISSION_LEVELS.deploy);
    assert.ok(TOOL_PERMISSION_LEVELS.deploy < TOOL_PERMISSION_LEVELS.admin);
  });

  it('maps built-in tools to explicit least-privilege tiers', () => {
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.fs_read, 'read');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.fs_write, 'write');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.shell_exec, 'execute');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.custom_tool_run, 'execute');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.custom_tool_delete, 'execute');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.ops_node_health, 'read');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS.office_create_docx, 'write');
  });

  it('fails closed for tools without an explicit permission mapping', () => {
    assert.throws(
      () => assertToolPermission('unregistered_tool', 'admin', 'dispatch_admission'),
      expectPolicyCode('tool_permission_unknown'),
    );
    const role = roleAt('admin', ['unregistered_tool']);
    assert.throws(
      () => validateDispatchRequest(
        { role: role.name, task: 'Unknown tool', inputs: { tool: 'unregistered_tool' } },
        role,
        { defaultWorkspace: PROJECT_ROOT, maxWaitSeconds: 25 },
      ),
      expectPolicyCode('tool_permission_unknown'),
    );
  });

  it('defaults legacy role YAML without permission_tier to read', () => {
    const parsed = RoleEntrySchema.parse({ adapter: 'tool_worker' });
    assert.equal(parsed.permission_tier, 'read');
    assert.equal(registry.requireEnabled('scout').permission_tier, 'read');
  });

  it('rejects write tools at dispatch admission for a read-only role', () => {
    const role = roleAt('read');
    assert.throws(
      () => validateDispatchRequest(
        { role: role.name, task: 'Write a file', inputs: { tool: 'fs_write', tool_args: { path: 'x.txt', content: 'x' } } },
        role,
        { defaultWorkspace: PROJECT_ROOT, maxWaitSeconds: 25 },
      ),
      expectPolicyCode('permission_denied'),
    );
  });

  it('requires deploy tier for deployment shell commands at admission', () => {
    const role = roleAt('execute');
    assert.throws(
      () => validateDispatchRequest(
        { role: role.name, task: 'Deploy website', inputs: { tool: 'shell_exec', tool_args: { command: 'npm run deploy -- --prod' } } },
        role,
        { defaultWorkspace: PROJECT_ROOT, maxWaitSeconds: 25 },
      ),
      expectPolicyCode('permission_denied'),
    );
    const accepted = validateDispatchRequest(
      { role: role.name, task: 'Run tests', inputs: { tool: 'shell_exec', tool_args: { command: 'npm test' } } },
      role,
      { defaultWorkspace: PROJECT_ROOT, maxWaitSeconds: 25 },
    );
    assert.equal(accepted.request.inputs?.tool, 'shell_exec');
  });

  it('requires deploy for publish/release/cluster changes but does not treat git push as deployment', () => {
    assert.throws(
      () => assertShellCommandPermission('netlify deploy --prod', 'execute', 'execution'),
      expectPolicyCode('permission_denied'),
    );
    assert.equal(assertShellCommandPermission('netlify deploy --prod', 'deploy', 'execution'), 'deploy');
    assert.throws(
      () => assertShellCommandPermission('vercel --prod', 'execute', 'execution'),
      expectPolicyCode('permission_denied'),
    );
    assert.throws(
      () => assertShellCommandPermission('bash ./deploy.sh', 'execute', 'execution'),
      expectPolicyCode('permission_denied'),
    );
    assert.throws(
      () => assertShellCommandPermission('curl -X POST https://api.example.invalid/deploy', 'execute', 'execution'),
      expectPolicyCode('permission_denied'),
    );
    assert.equal(assertShellCommandPermission('git push origin main', 'execute', 'execution'), 'execute');
    assert.equal(assertShellCommandPermission('npm run build', 'execute', 'execution'), 'execute');
    // Local dev commands must NOT be falsely escalated to deploy/admin
    assert.equal(assertShellCommandPermission('curl -X POST http://127.0.0.1:8790/health', 'execute', 'execution'), 'execute');
    assert.equal(assertShellCommandPermission('docker compose up -d', 'execute', 'execution'), 'execute');
    assert.equal(assertShellCommandPermission('node scripts/check-release-notes.mjs', 'execute', 'execution'), 'execute');
    assert.equal(assertShellCommandPermission('systemctl --user restart kdk-serve.service', 'execute', 'execution'), 'execute');
  });

  it('requires admin for host/service/package management and permits it only to admin', () => {
    assert.throws(
      () => assertShellCommandPermission('sudo systemctl restart kestrel', 'deploy', 'execution'),
      expectPolicyCode('permission_denied'),
    );
    assert.equal(assertShellCommandPermission('sudo systemctl restart kestrel', 'admin', 'execution'), 'admin');
    assert.throws(
      () => assertShellCommandPermission('ssh production.example.invalid', 'deploy', 'execution'),
      expectPolicyCode('permission_denied'),
    );
  });

  it('rechecks permissions at the deterministic tool execution boundary', async () => {
    await assert.rejects(
      () => runDeterministicTool('custom_tool_run', {
        workdir: PROJECT_ROOT,
        runId: 'permission-custom-script-test',
        stateStore: {} as StateStore,
        permissionTier: 'write',
        customToolsDir: path.join(PROJECT_ROOT, '.kestreldock', 'custom-tools'),
        toolArgs: { name: 'arbitrary_script' },
      }),
      expectPolicyCode('permission_denied'),
    );
    await assert.rejects(
      () => runDeterministicTool('shell_exec', {
        workdir: PROJECT_ROOT,
        runId: 'permission-deploy-execution-test',
        stateStore: {} as StateStore,
        permissionTier: 'execute',
        toolArgs: { command: 'vercel deploy --prod' },
      }),
      expectPolicyCode('permission_denied'),
    );
    await assert.rejects(
      () => runDeterministicTool('fs_write', {
        workdir: PROJECT_ROOT,
        runId: 'permission-deny-test',
        stateStore: {} as StateStore,
        permissionTier: 'read',
        toolArgs: { path: 'never-created.txt', content: 'blocked' },
      }),
      expectPolicyCode('permission_denied'),
    );
    await assert.rejects(fs.access(path.join(PROJECT_ROOT, 'never-created.txt')));
  });

  it('keeps filesystem confinement active even for a role with write/admin permission', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-permission-path-'));
    try {
      await assert.rejects(
        () => runDeterministicTool('fs_write', {
          workdir: root,
          runId: 'permission-path-test',
          stateStore: {} as StateStore,
          permissionTier: 'admin',
          toolArgs: { path: '../outside.txt', content: 'must not escape' },
        }),
        expectPolicyCode('path_traversal_blocked'),
      );
      await assert.rejects(fs.access(path.join(path.dirname(root), 'outside.txt')));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps read-only endpoint restrictions independent of the role tier', () => {
    const role = roleAt('admin');
    assert.throws(
      () => validateDispatchRequest(
        { role: role.name, task: 'Create a document', inputs: { tool: 'office_create_docx', tool_args: { filename: 'report.docx' } } },
        role,
        { defaultWorkspace: PROJECT_ROOT, maxWaitSeconds: 25, readOnlyMode: true },
      ),
      expectPolicyCode('readonly_endpoint_violation'),
    );
  });
});


const BUILTIN_ROLE_PERMISSION_MATRIX = [
  { file: 'roles/coding/reviewer/role.yaml', name: 'reviewer', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'none', data_policy: 'local_only' },
  { file: 'roles/coding/scout/role.yaml', name: 'scout', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'none', data_policy: 'local_only' },
  { file: 'roles/coding/tester/role.yaml', name: 'tester', permission_tier: 'execute', sandbox_profile: 'workspace_test_no_net', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/coding/writer/role.yaml', name: 'writer', permission_tier: 'execute', sandbox_profile: 'worktree_rw_no_net', write_access: 'isolated_worktree', data_policy: 'local_only' },
  { file: 'roles/copywriting/copy_editor/role.yaml', name: 'copy_editor', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/copywriting/drafter/role.yaml', name: 'drafter', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/data-analysis/analyst/role.yaml', name: 'analyst', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/general/cli_writer/role.yaml', name: 'cli_writer', permission_tier: 'execute', sandbox_profile: 'worktree_rw_no_net', write_access: 'workspace_direct', data_policy: 'cloud_allowed' },
  { file: 'roles/general/researcher/role.yaml', name: 'researcher', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/general/kimi_code_writer/role.yaml', name: 'kimi_code_writer', permission_tier: 'execute', sandbox_profile: 'worktree_rw_no_net', write_access: 'workspace_direct', data_policy: 'cloud_allowed' },
  { file: 'roles/general/tool_runner/role.yaml', name: 'tool_runner', permission_tier: 'execute', sandbox_profile: 'worktree_rw_no_net', write_access: 'workspace_direct', data_policy: 'local_only' },
  { file: 'roles/general/ui_inspector/role.yaml', name: 'ui_inspector', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'none', data_policy: 'local_only' },
  { file: 'roles/office/doc_assistant/role.yaml', name: 'doc_assistant', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/office/gworkspace_assistant/role.yaml', name: 'gworkspace_assistant', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'cloud_allowed' },
  { file: 'roles/office/sheet_analyst/role.yaml', name: 'sheet_analyst', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/office/slide_designer/role.yaml', name: 'slide_designer', permission_tier: 'write', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/office/slide_reviewer/role.yaml', name: 'slide_reviewer', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'none', data_policy: 'local_only' },
  { file: 'roles/ops/deployer/role.yaml', name: 'ops/deployer', permission_tier: 'deploy', sandbox_profile: 'readonly_local_only', write_access: 'none', data_policy: 'local_only' },
  { file: 'roles/ops/operator/role.yaml', name: 'ops/operator', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
  { file: 'roles/video/frame_reviewer/role.yaml', name: 'frame_reviewer', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'none', data_policy: 'local_only' },
  { file: 'roles/video/storyboarder/role.yaml', name: 'storyboarder', permission_tier: 'read', sandbox_profile: 'readonly_local_only', write_access: 'artifacts_only', data_policy: 'local_only' },
] as const;

describe('built-in role permission governance', () => {
  it('ships an explicit least-privilege policy for every built-in role', async () => {
    const discovered: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(fullPath);
        else if (entry.isFile() && entry.name === 'role.yaml') {
          discovered.push(path.relative(PROJECT_ROOT, fullPath).split(path.sep).join('/'));
        }
      }
    };
    await walk(path.join(PROJECT_ROOT, 'roles'));
    const expectedPaths = BUILTIN_ROLE_PERMISSION_MATRIX.map((entry) => entry.file).sort();
    assert.deepEqual(discovered.sort(), expectedPaths);
    assert.equal(BUILTIN_ROLE_PERMISSION_MATRIX.length, 21);

    for (const expected of BUILTIN_ROLE_PERMISSION_MATRIX) {
      const yaml = await fs.readFile(path.join(PROJECT_ROOT, expected.file), 'utf8');
      for (const key of ['permission_tier', 'sandbox_profile', 'write_access', 'data_policy'] as const) {
        assert.match(yaml, new RegExp('^' + key + ':\\s*' + expected[key] + '\\s*$', 'm'));
      }
      const role = registry.get(expected.name);
      assert.ok(role, 'role must be registered even when its group is disabled: ' + expected.name);
      assert.equal(role.permission_tier, expected.permission_tier);
      assert.equal(role.sandbox_profile, expected.sandbox_profile);
      assert.equal(role.write_access, expected.write_access);
      assert.equal(role.data_policy, expected.data_policy);
      assert.notEqual(role.permission_tier, 'admin');
      for (const toolName of role.tools) {
        const required = DETERMINISTIC_TOOL_PERMISSIONS[toolName];
        if (required) {
          assert.ok(TOOL_PERMISSION_LEVELS[role.permission_tier] >= TOOL_PERMISSION_LEVELS[required],
            role.id + ' exposes ' + toolName + ' above its grant');
        }
      }
      if (role.write_access === 'isolated_worktree') {
        assert.equal(role.sandbox_profile, 'worktree_rw_no_net');
      }
    }
  });

  it('keeps the general tool runner execute-tier with direct workspace confinement and full custom-tool lifecycle', () => {
    const role = registry.get('general/tool_runner');
    assert.ok(role);
    assert.equal(role.permission_tier, 'execute');
    assert.equal(role.sandbox_profile, 'worktree_rw_no_net');
    assert.equal(role.write_access, 'workspace_direct');
    assert.equal(role.data_policy, 'local_only');
    assert.ok(role.tools.includes('custom_tool_list'));
    assert.ok(role.tools.includes('custom_tool_create'));
    assert.ok(role.tools.includes('custom_tool_run'));
    assert.ok(role.tools.includes('custom_tool_delete'));
    assert.equal(assertToolPermission('custom_tool_run', 'execute', 'dispatch_admission'), 'execute');
    assert.equal(assertToolPermission('custom_tool_delete', 'execute', 'dispatch_admission'), 'execute');
    assert.throws(() => assertToolPermission('custom_tool_run', 'write', 'dispatch_admission'), expectPolicyCode('permission_denied'));
    assert.throws(() => assertToolPermission('ops_deploy_release', 'execute', 'dispatch_admission'), expectPolicyCode('permission_denied'));
  });

  it('keeps fixed-purpose fleet deployment operations at deploy tier and health probes at read tier', () => {
    const role = registry.get('ops/deployer');
    assert.ok(role);
    assert.equal(role.permission_tier, 'deploy');
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS['ops_node_health'], 'read');
    assert.equal(assertToolPermission('ops_node_health', role.permission_tier, 'dispatch_admission'), 'read');
    for (const toolName of ['ops_node_inventory', 'ops_deploy_preflight', 'ops_deploy_release']) {
      assert.equal(DETERMINISTIC_TOOL_PERMISSIONS[toolName], 'deploy');
      assert.equal(assertToolPermission(toolName, role.permission_tier, 'dispatch_admission'), 'deploy');
    }
  });

  it('permits business-data keys like model/base_url inside inputs.tool_args while blocking role overrides', () => {
    const accepted = validateDispatchRequest(
      {
        role: 'tool_runner',
        task: 'Create custom tool with model and base_url schema properties',
        inputs: {
          tool: 'custom_tool_create',
          tool_args: {
            name: 'api_checker',
            description: 'Checks local API',
            runtime: 'node',
            code: 'console.log("ok");',
            input_schema: {
              type: 'object',
              properties: {
                model: { type: 'string' },
                base_url: { type: 'string' },
                tools: { type: 'array' },
              },
            },
          },
        },
      },
      toolRunner,
      { defaultWorkspace: PROJECT_ROOT, maxWaitSeconds: 25 },
    );
    assert.equal(accepted.request.inputs?.tool, 'custom_tool_create');
  });

  it('exposes workspace tools for read-capable generic_agent roles and permits ~/.kestreldock/outputs when whitelisted', () => {
    const researcher = registry.requireEnabled('researcher');
    assert.equal(hasExtendedWorkspaceTools(researcher), true);
    assert.equal(hasExtendedWorkspaceTools({ ...researcher, tools: ['read'] }), true);

    const outputsDir = path.join(os.homedir(), '.kestreldock', 'outputs');
    const gatewayFile = path.join(os.homedir(), '.kestreldock', 'gateway.yaml');
    assert.doesNotThrow(() => assertWorkspaceAllowed(outputsDir, [outputsDir]));
    assert.throws(
      () => assertWorkspaceAllowed(gatewayFile, [path.join(os.homedir(), '.kestreldock')]),
      expectPolicyCode('workspace_not_allowed'),
    );
  });

  it('supports single_owner tenancy mode and platform_operator OAuth clients while preserving multi_tenant isolation', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-tenancy-mode-'));
    try {
      const store = new GatewayAuthStore(path.join(tmpDir, 'gateway.yaml'));
      assert.equal(store.getTenancyMode(), 'multi_tenant');

      const tenantClient = store.createOAuthClient({ name: 'team-x', tenantId: 'team-x' });
      const opClient = store.createOAuthClient({ name: 'my-gemini', platformOperator: true });
      assert.equal(tenantClient.tenant_id, 'tenant:team-x');
      assert.equal(tenantClient.platform_operator, false);
      assert.equal(opClient.tenant_id, null);
      assert.equal(opClient.platform_operator, true);

      const tenantTok = store.issueAccessToken({ clientId: tenantClient.client_id, readOnly: false });
      const opTok = store.issueAccessToken({ clientId: opClient.client_id, readOnly: false });
      const vTenant = store.verifyBearerToken(tenantTok.access_token);
      const vOp = store.verifyBearerToken(opTok.access_token);
      assert.equal(vTenant.tenantId, 'tenant:team-x');
      assert.equal(vTenant.platformOperator, false);
      assert.equal(vOp.tenantId, null);
      assert.equal(vOp.platformOperator, true);

      // Switching gateway to single_owner grants platform operator scope to non-tenant-pinned clients
      store.setTenancyMode('single_owner');
      assert.equal(store.getTenancyMode(), 'single_owner');
      const dcrTok = store.issueAccessToken({ clientId: 'kdk_client_dcr_test', readOnly: false });
      const vDcr = store.verifyBearerToken(dcrTok.access_token);
      assert.equal(vDcr.tenantId, null);
      assert.equal(vDcr.platformOperator, true);
      // Explicitly tenant-pinned client stays isolated even in single_owner mode
      assert.equal(store.verifyBearerToken(tenantTok.access_token).tenantId, 'tenant:team-x');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
