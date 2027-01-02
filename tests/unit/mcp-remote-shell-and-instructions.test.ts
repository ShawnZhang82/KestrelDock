import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CallToolRequestSchema, InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { runOpsFleetDeterministicTool } from '../../dispatcher/adapters/ops-fleet-tools.js';
import type { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { buildMcpServerInstructions, compactListNodesResult, createKestrelDockMcpServer } from '../../dispatcher/core/mcp-server.js';
import { TaskDispatchPlanner } from '../../dispatcher/core/dispatcher/execution/dispatch-planner.js';
import {
  assertNoPlaintextSudoPassword,
  assertReadOnlyInspectCommand,
  executeNodeOpsShell,
} from '../../dispatcher/core/node-ops-shell.js';
import { bootstrapVpsNode } from '../../dispatcher/core/node-bootstrap.js';
import { buildOpsToolRuntime } from '../../dispatcher/core/ops-tool-runtime.js';
import { PolicyViolationError } from '../../dispatcher/core/policy.js';

function getServerRequestHandler(server: any, method: string): (req: any) => Promise<any> {
  const handlers: Map<string, (req: any) => Promise<any>> | undefined = server?._requestHandlers;
  const handler = handlers?.get(method);
  assert.ok(handler, `expected MCP server handler for '${method}'`);
  return handler;
}

test('buildMcpServerInstructions adapts cleanly to enabled groups, readOnly mode, and trustMode', () => {
  const coreOnly = buildMcpServerInstructions({
    enabledGroups: ['core'],
    readOnly: false,
    trustMode: 'personal',
    localNodeId: 'kdk-hub',
  });
  assert.match(coreOnly, /kdk-hub/);
  assert.match(coreOnly, /run_node_shell/);
  assert.match(coreOnly, /list_nodes/);
  assert.match(coreOnly, /backends_ok=false/);
  assert.match(coreOnly, /ops-assistant/);
  assert.match(coreOnly, /sudo -S/);
  assert.doesNotMatch(coreOnly, /## Workflows, Agents & Schedules/);
  assert.doesNotMatch(coreOnly, /## Fleet Ops & Telemetry/);

  const coreAndWorkflow = buildMcpServerInstructions({
    enabledGroups: ['core', 'workflow'],
    readOnly: false,
    trustMode: 'team',
    localNodeId: 'kdk-hub',
  });
  assert.match(coreAndWorkflow, /trust_mode: team/);
  assert.match(coreAndWorkflow, /## Workflows, Agents & Schedules/);
  assert.match(coreAndWorkflow, /ops\.host-change/);
  assert.match(coreAndWorkflow, /approve_workflow_stage/);
  assert.doesNotMatch(coreAndWorkflow, /## Fleet Ops & Telemetry/);

  const fullRo = buildMcpServerInstructions({
    enabledGroups: 'all',
    readOnly: true,
    trustMode: 'personal',
    localNodeId: 'kdk-hub',
  });
  assert.match(fullRo, /READ-ONLY/);
  assert.match(fullRo, /## Fleet Ops & Telemetry/);
  assert.match(fullRo, /ops_execute_action/);
  assert.doesNotMatch(fullRo, /use `run_node_shell/);
});

test('createKestrelDockMcpServer advertises dynamic instructions during MCP initialize', async () => {
  const fakeDispatcher = {
    config: {
      security: {
        mcpToolGroups: ['core', 'workflow'],
        trustMode: 'personal',
      },
    },
    nodeFederation: {
      localNodeId: 'kdk-hub',
    },
    registry: { listGroups: () => [], listAll: () => [] },
  } as unknown as KestrelDockDispatcher;

  const server = createKestrelDockMcpServer(fakeDispatcher);
  const initHandler = getServerRequestHandler(server, InitializeRequestSchema.shape.method.value);
  const res = await initHandler({
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  });
  assert.equal(typeof res.instructions, 'string');
  assert.match(res.instructions, /run_node_shell/);
  assert.match(res.instructions, /## Workflows, Agents & Schedules/);
  assert.doesNotMatch(res.instructions, /## Fleet Ops & Telemetry/);
});

test('run_node_shell enforces readOnly, explicit node, readonly_only, allow_remote_shell, audits, and returns flat shell output', async () => {
  const recordedEvents: Array<Record<string, unknown>> = [];
  const dispatchedCalls: Array<Record<string, unknown>> = [];
  const nodes: Record<string, any> = {
    'tokyo-vps': { id: 'tokyo-vps', enabled: true, readonly_only: false, allow_remote_shell: true },
    'readonly-node': { id: 'readonly-node', enabled: true, readonly_only: true, allow_remote_shell: true },
    'no-shell-node': { id: 'no-shell-node', enabled: true, readonly_only: false, allow_remote_shell: false },
    'disabled-node': { id: 'disabled-node', enabled: false, readonly_only: false, allow_remote_shell: true },
  };

  const fakeDispatcher = {
    config: { security: { mcpToolGroups: ['core'], trustMode: 'personal', mcpVerboseDefault: false } },
    nodeFederation: {
      localNodeId: 'kdk-hub',
      getNode: (id: string) => nodes[id],
    },
    registry: { listGroups: () => [], listAll: () => [] },
    stateStore: {
      recordOperationsEvent: (ev: Record<string, unknown>) => recordedEvents.push(ev),
    },
    dispatchTask: async (req: Record<string, unknown>) => {
      dispatchedCalls.push(req);
      return {
        run_id: 'node:tokyo-vps::run_123',
        node_id: 'tokyo-vps',
        role: 'general/tool_runner',
        status: 'succeeded',
        summary: 'Command exited with code 0 in 42ms.',
        result: {
          tool: 'shell_exec',
          ok: true,
          stats: {
            exit_code: 0,
            timed_out: false,
            duration_ms: 42,
            cwd: '/opt/kestreldock',
            stdout_preview: 'active\n',
            stderr_preview: '',
            truncated: false,
          },
        },
        artifacts: [{ name: 'shell-output.log' }],
      };
    },
  } as unknown as KestrelDockDispatcher;

  // 1. Read-only gateway blocks run_node_shell
  const roServer = createKestrelDockMcpServer(fakeDispatcher, { readOnly: true });
  const roCall = getServerRequestHandler(roServer, CallToolRequestSchema.shape.method.value);
  const roRes = await roCall({
    method: 'tools/call',
    params: { name: 'run_node_shell', arguments: { target_node: 'tokyo-vps', command: 'id', reason: 'check' } },
  });
  assert.equal(roRes.isError, true);
  assert.match(roRes.content[0].text, /read_only_forbidden/);

  // 2. Read-write gateway checks explicit node, readonly_only, allow_remote_shell, disabled
  const rwServer = createKestrelDockMcpServer(fakeDispatcher, {
    auditContext: { initiator: 'remote_mcp', initiatorId: 'kdk_claude-web' },
  });
  const rwCall = getServerRequestHandler(rwServer, CallToolRequestSchema.shape.method.value);

  const autoRes = await rwCall({
    method: 'tools/call',
    params: { name: 'run_node_shell', arguments: { target_node: 'auto', command: 'id', reason: 'check' } },
  });
  assert.equal(autoRes.isError, true);
  assert.match(JSON.parse(autoRes.content[0].text).error.message, /not "auto"/);

  const roNodeRes = await rwCall({
    method: 'tools/call',
    params: { name: 'run_node_shell', arguments: { target_node: 'readonly-node', command: 'id', reason: 'check' } },
  });
  assert.equal(roNodeRes.isError, true);
  assert.match(roNodeRes.content[0].text, /readonly_node_violation/);

  const noShellRes = await rwCall({
    method: 'tools/call',
    params: { name: 'run_node_shell', arguments: { target_node: 'no-shell-node', command: 'id', reason: 'check' } },
  });
  assert.equal(noShellRes.isError, true);
  assert.match(noShellRes.content[0].text, /remote_shell_disabled/);

  const disabledRes = await rwCall({
    method: 'tools/call',
    params: { name: 'run_node_shell', arguments: { target_node: 'disabled-node', command: 'id', reason: 'check' } },
  });
  assert.equal(disabledRes.isError, true);
  assert.match(disabledRes.content[0].text, /node_disabled/);

  // 3. Valid remote call executes via general/tool_runner shell_exec, audits reason, and returns flat stdout/exit_code
  const okRes = await rwCall({
    method: 'tools/call',
    params: {
      name: 'run_node_shell',
      arguments: {
        target_node: 'tokyo-vps',
        command: 'systemctl is-active hysteria-server',
        reason: 'Check hy2 service status',
        timeout_seconds: 30,
      },
    },
  });
  assert.notEqual(okRes.isError, true);
  assert.equal(dispatchedCalls.length, 1);
  assert.equal(dispatchedCalls[0]!['role'], 'general/tool_runner');
  assert.equal(dispatchedCalls[0]!['target_node'], 'tokyo-vps');
  assert.deepEqual(dispatchedCalls[0]!['inputs'], {
    tool: 'shell_exec',
    tool_args: { command: 'systemctl is-active hysteria-server', timeout_seconds: 30 },
  });
  assert.equal(recordedEvents.length, 1);
  assert.equal(recordedEvents[0]!['sourceEventType'], 'mcp.run_node_shell');

  const body = JSON.parse(okRes.content[0].text);
  assert.equal(body.run_id, 'node:tokyo-vps::run_123');
  assert.equal(body.node_id, 'tokyo-vps');
  assert.equal(body.exit_code, 0);
  assert.equal(body.stdout, 'active\n');
  assert.equal(body.stderr, '');
});

test('TaskDispatchPlanner blocks direct dispatch_task shell_exec bypass when allow_remote_shell=false and compactListNodesResult exposes policy flags', () => {
  const planner = new TaskDispatchPlanner(
    {
      nodeFederation: {
        getNode: (id: string) =>
          id === 'laptop'
            ? { id: 'laptop', enabled: true, readonly_only: false, allow_remote_shell: false }
            : undefined,
        assertRoleAllowedOnNode: () => {},
      },
    } as any,
    {} as any,
  );

  assert.throws(
    () =>
      planner.prepareRemoteDispatch(
        'laptop',
        { role: 'general/tool_runner', task: 'run shell', inputs: { tool: 'shell_exec', tool_args: { command: 'id' } } },
        { id: 'general/tool_runner', adapter: 'tool_worker', write_access: 'workspace_direct' } as any,
      ),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'remote_shell_disabled',
  );

  // Trusted internal read-only inspect (allowReadOnlyShell: true) is permitted consistently across agent/ssh channels
  assert.doesNotThrow(() =>
    planner.prepareRemoteDispatch(
      'laptop',
      { role: 'general/tool_runner', task: 'inspect', inputs: { tool: 'shell_exec', tool_args: { command: 'id' } } },
      { id: 'general/tool_runner', adapter: 'tool_worker', write_access: 'workspace_direct' } as any,
      { allowReadOnlyShell: true },
    ),
  );

  const compact = compactListNodesResult({
    nodes: [
      { id: 'tokyo-vps', online: true, readonly_only: false, allow_remote_shell: true, ops_ssh_enabled: true },
      { id: 'laptop', online: true, readonly_only: false, allow_remote_shell: false, ops_ssh_enabled: false },
    ],
  });
  assert.deepEqual(compact['nodes'], [
    { id: 'tokyo-vps', online: true, readonly_only: false, allow_remote_shell: true, ops_ssh_enabled: true },
    { id: 'laptop', online: true, readonly_only: false, allow_remote_shell: false, ops_ssh_enabled: false },
  ]);
});

test('assertNoPlaintextSudoPassword and assertReadOnlyInspectCommand enforce strict safety boundaries', () => {
  assert.doesNotThrow(() => assertNoPlaintextSudoPassword('sudo -n /usr/local/sbin/kdk-hy2-apply /tmp/cfg.yaml'));
  assert.throws(
    () => assertNoPlaintextSudoPassword('sudo -S systemctl restart hysteria-server'),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'plaintext_sudo_password_forbidden',
  );
  assert.throws(
    () => assertNoPlaintextSudoPassword('echo secret | sudo systemctl restart hysteria-server'),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'plaintext_sudo_password_forbidden',
  );
  assert.throws(
    () => assertNoPlaintextSudoPassword('sudo id', 'mypassword\n'),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'plaintext_sudo_password_forbidden',
  );

  assert.doesNotThrow(() => assertReadOnlyInspectCommand('id && uname -a && sudo -n -l 2>/dev/null || true'));
  assert.doesNotThrow(() => assertReadOnlyInspectCommand('systemctl status hysteria-server --no-pager 2>&1'));
  assert.doesNotThrow(() => assertReadOnlyInspectCommand('cat /etc/hosts 1>/dev/null'));
  for (const forbidden of [
    'echo foo > /etc/hysteria/config.yaml',
    'echo foo 1>/etc/hysteria/config.yaml',
    'id 2>/tmp/pwn',
    'id &>/tmp/pwn',
    'dd if=/dev/zero of=/tmp/test.img bs=1M count=1',
    'find /tmp -name "*.log" -delete',
    'echo /tmp/a | xargs rm',
    'python3 -c "open(\'/tmp/a\', \'w\').write(\'x\')"',
    'bash -c "echo x > /tmp/a"',
    'sysctl -w net.ipv4.ip_forward=1',
    'crontab -r',
    'systemctl restart hysteria-server',
    'sed -i "s/a/b/" /etc/hysteria/config.yaml',
  ]) {
    assert.throws(
      () => assertReadOnlyInspectCommand(forbidden),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'readonly_inspect_violation',
      `expected readonly inspect guard to block: ${forbidden}`,
    );
  }
});

test('executeNodeOpsShell supports ops_ssh key allowlist channel and auto routing without requiring node LLM backends', async () => {
  const sshInvocations: Array<Record<string, unknown>> = [];
  const agentInvocations: Array<Record<string, unknown>> = [];
  const fakeDispatcher = {
    config: { security: { trustMode: 'personal' } },
    nodeFederation: {
      localNodeId: 'kdk-hub',
      getNode: (id: string) =>
        id === 'tokyo-vps'
          ? {
              id: 'tokyo-vps',
              enabled: true,
              readonly_only: false,
              allow_remote_shell: true,
              ops_ssh: {
                enabled: true,
                host: '100.93.230.97',
                port: 22,
                username: 'root',
                identity_file: '~/.kestreldock/secrets/kdk-hub-ops_ed25519',
                known_hosts_file: '~/.kestreldock/secrets/known_hosts',
              },
            }
          : id === 'nanjing-vps'
            ? { id: 'nanjing-vps', enabled: true, readonly_only: false, allow_remote_shell: true }
            : undefined,
    },
    stateStore: { recordOperationsEvent: () => {} },
    dispatchTask: async (req: Record<string, unknown>) => {
      agentInvocations.push(req);
      return {
        run_id: 'node:nanjing-vps::r1',
        node_id: 'nanjing-vps',
        status: 'succeeded',
        summary: 'ok',
        result: { stats: { exit_code: 0, stdout_preview: 'ok\n', stderr_preview: '' } },
      };
    },
  } as unknown as KestrelDockDispatcher;

  // Explicit channel="ssh" on configured node
  const sshRes = await executeNodeOpsShell(fakeDispatcher, {
    targetNode: 'tokyo-vps',
    channel: 'ssh',
    command: 'systemctl status hysteria-server --no-pager',
    reason: 'Inspect hy2 status via ops_ssh',
    sshExec: async (inp) => {
      sshInvocations.push(inp as unknown as Record<string, unknown>);
      return { exitCode: 0, stdout: 'active (running)\n', stderr: '', timedOut: false, durationMs: 35, truncated: false };
    },
  });
  assert.equal(sshRes.channel, 'ssh');
  assert.equal(sshRes.status, 'succeeded');
  assert.equal(sshRes.exit_code, 0);
  assert.equal(sshRes.stdout, 'active (running)\n');
  assert.equal(sshInvocations.length, 1);

  // channel="auto" selects ssh for privileged /etc command on ops_ssh-enabled node
  const autoSsh = await executeNodeOpsShell(fakeDispatcher, {
    targetNode: 'tokyo-vps',
    channel: 'auto',
    command: 'cat /etc/hysteria/config.yaml',
    reason: 'Read hy2 config',
    sshExec: async () => ({ exitCode: 0, stdout: 'listen: :443\n', stderr: '', timedOut: false, durationMs: 20, truncated: false }),
  });
  assert.equal(autoSsh.channel, 'ssh');

  // channel="auto" degrades cleanly to zero-model agent channel when ops_ssh is not configured
  const autoAgent = await executeNodeOpsShell(fakeDispatcher, {
    targetNode: 'nanjing-vps',
    channel: 'auto',
    command: 'df -h',
    reason: 'Check disk on model-less node',
  });
  assert.equal(autoAgent.channel, 'agent');
  assert.equal(agentInvocations.length, 1);
  assert.equal(agentInvocations[0]!['role'], 'general/tool_runner');

  // Explicit channel="ssh" fails closed on node without ops_ssh
  await assert.rejects(
    () =>
      executeNodeOpsShell(fakeDispatcher, {
        targetNode: 'nanjing-vps',
        channel: 'ssh',
        command: 'id',
        reason: 'test',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'ops_ssh_not_configured',
  );
});

test('ops_host_shell enforces persisted approval stage and scope match before mode="apply"', async () => {
  const executed: Array<Record<string, unknown>> = [];
  let approvalState: any = null;
  const runtime = buildOpsToolRuntime({
    config: { paths: { userDataDir: '/tmp' } } as any,
    stateStore: {} as any,
    releaseDryRun: async () => ({}),
    context: { taskRunId: 'run_stage_1', parentRunId: 'wfr_host_1', traceId: null },
    getLocalHost: () =>
      ({
        nodeFederation: { localNodeId: 'kdk-hub', listNodes: () => [], probeAllNodes: async () => [], probeNode: async () => ({}), restartNode: async () => ({}) },
        stateStore: {} as any,
        config: { paths: { userDataDir: '/tmp' } } as any,
        listActiveRunIds: () => new Set<string>(),
        getWorkspacesDir: () => '/tmp',
        runLifecyclePlan: async () => ({}),
        runLifecycleApplyBounded: async () => ({}),
        auditReleaseCache: async () => ({}),
        warmReleaseCache: async () => ({}),
        executeReleaseRollout: async () => ({ result: {}, verification: {}, verified: true }),
        executeHubServiceRestart: async () => ({ result: {}, verification: {}, verified: true }),
        setRoleConcurrencyLimit: async () => ({ result: {}, verification: {}, verified: true }),
        getApprovalStageState: () => approvalState,
        executeHostShell: async (args: any) => {
          executed.push(args);
          return { ok: true, mode: args.mode, target_node: args.target_node, channel: 'ssh', exit_code: 0, stdout: 'done\n', stderr: '', verified: true };
        },
      }) as any,
  });

  // 1. Inspect runs without approval
  const inspectRes = await runtime.executeHostShell!({
    mode: 'inspect',
    target_node: 'tokyo-vps',
    channel: 'ssh',
    command: 'systemctl status hysteria-server',
    reason: 'inspect',
  });
  assert.equal(inspectRes['ok'], true);

  // 2. Apply without approval fails closed
  await assert.rejects(
    () =>
      runtime.executeHostShell!({
        mode: 'apply',
        target_node: 'tokyo-vps',
        channel: 'ssh',
        command: 'systemctl restart hysteria-server',
        reason: 'apply',
        approval_node_id: 'approve_change',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'ops_approval_required',
  );

  // 3. Apply with mismatched command, channel, or verify_command fails closed
  approvalState = {
    status: 'succeeded',
    approvalStatus: 'approved',
    approverId: 'shawn',
    reviewInputs: {
      target_node: 'tokyo-vps',
      channel: 'ssh',
      apply_command: 'systemctl reload hysteria-server',
      verify_command: 'systemctl is-active hysteria-server',
    },
  };
  await assert.rejects(
    () =>
      runtime.executeHostShell!({
        mode: 'apply',
        target_node: 'tokyo-vps',
        channel: 'ssh',
        command: 'systemctl restart hysteria-server',
        verify_command: 'systemctl is-active hysteria-server',
        reason: 'apply',
        approval_node_id: 'approve_change',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'ops_approval_scope_mismatch',
  );
  approvalState.reviewInputs.apply_command = 'systemctl restart hysteria-server';
  await assert.rejects(
    () =>
      runtime.executeHostShell!({
        mode: 'apply',
        target_node: 'tokyo-vps',
        channel: 'agent',
        command: 'systemctl restart hysteria-server',
        verify_command: 'systemctl is-active hysteria-server',
        reason: 'apply',
        approval_node_id: 'approve_change',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'ops_approval_scope_mismatch',
  );
  await assert.rejects(
    () =>
      runtime.executeHostShell!({
        mode: 'apply',
        target_node: 'tokyo-vps',
        channel: 'ssh',
        command: 'systemctl restart hysteria-server',
        verify_command: 'true',
        reason: 'apply',
        approval_node_id: 'approve_change',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'ops_approval_scope_mismatch',
  );

  // 4. Apply with matching approved target_node, channel, apply_command, and verify_command succeeds
  const applyRes = await runtime.executeHostShell!({
    mode: 'apply',
    target_node: 'tokyo-vps',
    channel: 'ssh',
    command: 'systemctl restart hysteria-server',
    verify_command: 'systemctl is-active hysteria-server',
    reason: 'apply',
    approval_node_id: 'approve_change',
  });
  assert.equal(applyRes['ok'], true);
  assert.equal(executed.length, 2);
  assert.equal(executed[1]!['approver_id'], 'shawn');

  // 5. runOpsFleetDeterministicTool propagates mode="apply" command/verify failure loudly while allowing non-zero inspect exit codes
  const inspectNonZero = await runOpsFleetDeterministicTool(
    'ops_host_shell',
    { mode: 'inspect', target_node: 'tokyo-vps', command: 'systemctl is-active stopped-svc', reason: 'check' },
    {
      opsRuntime: {
        executeHostShell: async () => ({
          ok: false,
          verified: false,
          exit_code: 3,
          stdout: 'inactive\n',
          stderr: '',
          summary_text: 'exited 3',
        }),
      } as any,
    },
  );
  assert.equal(inspectNonZero.ok, true);

  await assert.rejects(
    () =>
      runOpsFleetDeterministicTool(
        'ops_host_shell',
        { mode: 'apply', target_node: 'tokyo-vps', command: 'systemctl restart bad', reason: 'fix', approval_node_id: 'approve_change' },
        {
          opsRuntime: {
            executeHostShell: async () => ({
              ok: false,
              verified: false,
              exit_code: 1,
              stdout: '',
              stderr: 'Unit bad.service not found',
              summary_text: 'SSH command exited with code 1',
            }),
          } as any,
        },
      ),
    /ops_host_shell\(apply\) failed on 'tokyo-vps'/,
  );

  await assert.rejects(
    () =>
      runOpsFleetDeterministicTool(
        'ops_host_shell',
        { mode: 'apply', target_node: 'tokyo-vps', command: 'systemctl restart ok', verify_command: 'curl -f localhost', reason: 'fix', approval_node_id: 'approve_change' },
        {
          opsRuntime: {
            executeHostShell: async () => ({
              ok: true,
              verified: false,
              exit_code: 0,
              verify_exit_code: 7,
              verify_stderr: 'Failed to connect',
              summary_text: 'Apply succeeded on tokyo-vps, but verify_command failed (exit_code=7).',
            }),
          } as any,
        },
      ),
    /verified=false/,
  );
});

test('bootstrapVpsNode supports key & password modes, blocks readOnly/injection, scrubs secrets from logs/audit, and passes real dry-run script', async () => {
  const audits: Array<Record<string, unknown>> = [];
  const probedNodes: Array<{ id: string; opts: unknown }> = [];
  const fakeDispatcher = {
    config: { paths: { nodesFile: '/tmp/nodes.yaml' }, security: { mcpToolGroups: ['core'], trustMode: 'personal' } },
    nodeFederation: {
      localNodeId: 'kdk-hub',
      probeNode: async (id: string, opts: unknown) => {
        probedNodes.push({ id, opts });
        return { online: true };
      },
    },
    registry: { listGroups: () => [], listAll: () => [] },
    stateStore: { recordOperationsEvent: (ev: Record<string, unknown>) => audits.push(ev) },
  } as unknown as KestrelDockDispatcher;

  // 1. Blocks readOnly gateway and option-injection hostnames
  await assert.rejects(
    () =>
      bootstrapVpsNode(fakeDispatcher, {
        nodeId: 'sg-vps',
        host: '1.2.3.4',
        authMode: 'key',
        reason: 'test',
        readOnly: true,
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'read_only_forbidden',
  );
  await assert.rejects(
    () =>
      bootstrapVpsNode(fakeDispatcher, {
        nodeId: 'sg-vps',
        host: '-oProxyCommand=evil',
        authMode: 'key',
        reason: 'test',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_request',
  );
  await assert.rejects(
    () =>
      bootstrapVpsNode(fakeDispatcher, {
        nodeId: 'sg-vps',
        host: '1.2.3.4',
        authMode: 'password',
        reason: 'test',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_request',
  );

  // 2. Password mode passes password ONLY via env (never argv), scrubs password & tskey from logs/errors/audits
  let capturedInput: any = null;
  const pwRes = await bootstrapVpsNode(fakeDispatcher, {
    nodeId: 'sg-vps',
    host: '203.0.113.10',
    port: 2222,
    username: 'root',
    authMode: 'password',
    password: 'SuperSecretInitPass99!',
    tailscaleAuthKey: 'tskey-auth-secret12345',
    disablePasswordAuth: true,
    reason: 'Onboard new Singapore VPS',
    scriptRunner: async (inp) => {
      capturedInput = inp;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          node_id: 'sg-vps',
          tailscale_ip: '100.88.1.2',
          ops_ssh_enabled: true,
          password_auth_disabled: true,
        }),
        stderr: 'debug leaked SuperSecretInitPass99! and tskey-auth-secret12345',
        timedOut: false,
      };
    },
  });
  assert.ok(capturedInput, 'scriptRunner invoked');
  assert.equal(capturedInput.args.includes('SuperSecretInitPass99!'), false, 'password must never appear in argv');
  assert.equal(capturedInput.args.includes('tskey-auth-secret12345'), false, 'tailscale key must never appear in argv');
  assert.equal(capturedInput.env.KDK_BOOTSTRAP_PASSWORD, 'SuperSecretInitPass99!');
  assert.equal(capturedInput.env.KDK_TAILSCALE_AUTH_KEY, 'tskey-auth-secret12345');
  assert.equal(capturedInput.args.includes('--disable-password-auth'), true);
  assert.equal(pwRes['ok'], true);
  assert.equal(pwRes['federation_probe_online'], true);
  assert.equal(probedNodes.length, 1);
  assert.equal(probedNodes[0]!.id, 'sg-vps');
  assert.doesNotMatch(String(pwRes['logs_tail'] ?? ''), /SuperSecretInitPass99!|tskey-auth-secret12345/);
  assert.equal(audits.length, 1);
  assert.doesNotMatch(JSON.stringify(audits[0]), /SuperSecretInitPass99!|tskey-auth-secret12345/);

  // 2b. identity_file expands ~/ to absolute path and blocks option-injection leading '-'
  await assert.rejects(
    () =>
      bootstrapVpsNode(fakeDispatcher, {
        nodeId: 'sg-vps',
        host: '203.0.113.10',
        authMode: 'key',
        identityFile: '-oProxyCommand=evil',
        reason: 'test',
      }),
    (err: unknown) => err instanceof PolicyViolationError && err.code === 'invalid_request',
  );
  let keyArgs: string[] = [];
  await bootstrapVpsNode(fakeDispatcher, {
    nodeId: 'sg-vps',
    host: '203.0.113.10',
    authMode: 'key',
    identityFile: '~/.ssh/id_ed25519',
    dryRun: true,
    reason: 'check tilde expansion',
    scriptRunner: async (inp) => {
      keyArgs = inp.args;
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, dry_run: true }), stderr: '', timedOut: false };
    },
  });
  const idIdx = keyArgs.indexOf('--identity-file');
  assert.ok(idIdx >= 0, 'expected --identity-file arg');
  assert.equal(keyArgs[idIdx + 1], path.join(os.homedir(), '.ssh/id_ed25519'));

  // 3. Tenant-scoped principal is blocked from calling bootstrap_vps_node via MCP
  const tenantServer = createKestrelDockMcpServer(fakeDispatcher, {
    auditContext: { initiator: 'remote_mcp', initiatorId: 'tenant-user', tenantId: 'tenant_a' },
  });
  const tenantCall = getServerRequestHandler(tenantServer, CallToolRequestSchema.shape.method.value);
  const tenantRes = await tenantCall({
    method: 'tools/call',
    params: {
      name: 'bootstrap_vps_node',
      arguments: { node_id: 'sg-vps', host: '203.0.113.10', auth_mode: 'key', dry_run: true, reason: 'test' },
    },
  });
  assert.equal(tenantRes.isError, true);
  assert.match(tenantRes.content[0].text, /platform_operator_required/);

  // 4. Real scripts/linux/bootstrap-new-node.sh --dry-run executes cleanly end-to-end
  const dryRes = await bootstrapVpsNode(fakeDispatcher, {
    nodeId: 'sg-vps',
    host: '203.0.113.10',
    username: 'root',
    authMode: 'key',
    hubTailscaleIp: '100.104.252.87',
    disablePasswordAuth: true,
    dryRun: true,
    reason: 'Preview new VPS bootstrap plan',
  });
  assert.equal(dryRes['ok'], true);
  assert.equal(dryRes['dry_run'], true);
  assert.equal(dryRes['node_id'], 'sg-vps');
  assert.equal(dryRes['auth_mode'], 'key');
  assert.equal(dryRes['disable_password_auth'], true);
  assert.ok(Array.isArray(dryRes['steps']) && (dryRes['steps'] as unknown[]).length === 7);
});
