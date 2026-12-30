import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import YAML from 'yaml';
import { CliWorkerAdapter } from '../../dispatcher/adapters/cli-worker.js';
import { WorkerRegistry } from '../../dispatcher/core/worker-registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import type { RoleDefinition, WorkerExecutionContext } from '../../dispatcher/core/types.js';

test('CliWorker ACP handles colliding id=1 permission request safely and emits tool progress without hanging', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-acp-perm-'));
  const serverScript = path.join(tmp, 'fake-acp-server.mjs');
  fs.writeFileSync(serverScript, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let promptId = null;
const watchdog = setTimeout(() => { console.error('fake ACP watchdog timeout waiting client response'); process.exit(4); }, 6000);
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim().startsWith('{')) return;
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'sess_test', modes: { currentModeId: 'auto', availableModes: [{ id: 'plan' }, { id: 'auto' }] } } });
  } else if (m.method === 'session/prompt') {
    promptId = m.id;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_test', update: { sessionUpdate: 'tool_call', toolCallId: 'tc_9', title: 'Playwright verify', kind: 'execute', status: 'in_progress' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_test', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_9', status: 'in_progress' } } });
    // Agent->client request deliberately using numeric id 1 to collide with client's initialize id
    send({ jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: { sessionId: 'sess_test', options: [
      { optionId: 'allow_always_x', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'allow_once_x', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_x', kind: 'reject_once', name: 'Reject' }
    ] } });
  } else if (m.id === 1 && !m.method) {
    const opt = m.result?.outcome?.optionId;
    if (opt !== 'allow_once_x') { console.error('unexpected permission outcome ' + JSON.stringify(m)); process.exit(3); }
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_test', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已实测完成游戏' } } } });
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    clearTimeout(watchdog);
  }
});
`, { mode: 0o755 });

  const workersYaml = path.join(tmp, 'workers.yaml');
  fs.writeFileSync(workersYaml, YAML.stringify({
    version: 1,
    workers: {
      fake_acp: {
        title: 'Fake ACP',
        enabled: true,
        command: process.execPath,
        args: [serverScript],
        prompt_mode: 'arg',
        output_mode: 'text',
        network_policy: 'allow_egress',
        use_os_sandbox: false,
        fallback_to_builtin: false,
        fallback_on_error: false,
        timeout_seconds: 30,
        protocol: 'acp',
        auth_check: { acp_args: [serverScript] },
      },
    },
  }));
  const store = new StateStore(path.join(tmp, 's.sqlite'), path.join(tmp, 'runs'));
  const registry = new WorkerRegistry(workersYaml);
  const adapter = new CliWorkerAdapter(store, registry);
  const events: Array<Record<string, unknown>> = [];
  const role = {
    id: 'coding/writer',
    name: 'writer',
    adapter: 'cli_worker',
    allowed_workers: ['fake_acp'],
    worker_id: 'fake_acp',
    permission_tier: 'execute',
    write_access: 'workspace_write',
    tools: [],
    mcp_tools: [],
    soulContent: 's',
    skillContents: [],
    max_turns: 4,
    timeout_seconds: 30,
  } as unknown as RoleDefinition;
  try {
    const out = await adapter.execute({
      runId: 'run_acp_perm_test',
      role,
      request: { role: role.id, task: 'build game', inputs: { workspace: tmp } },
      workspace: { workdir: tmp, sourcePath: tmp, cleanup: async () => {} } as never,
      runDir: path.join(tmp, 'run_dir'),
      artifactsDir: path.join(tmp, 'run_dir', 'artifacts'),
      prePipelineArtifacts: [],
      prePipelineSummaryText: '',
      platform: createGenericPlatformProvider(),
      structuredOutputMode: 'raw_text',
      resultSchema: {},
      toolCommandProfiles: {},
      resolvedWorker: { adapterName: 'cli_worker', workerId: 'fake_acp' } as never,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
      onPid: () => {},
      onEvent: (ev: Record<string, unknown>) => events.push(ev),
    } as unknown as WorkerExecutionContext);
    assert.ok(out.rawText.includes('已实测完成游戏'), `expected final summary text, got: ${out.rawText}`);
    assert.equal(out.rawText.includes('Playwright verify'), false, 'tool title must not pollute final prose summary');
    const toolEvents = events.filter((e) => e['type'] === 'cli_worker_acp_tool');
    assert.ok(toolEvents.length >= 2 && toolEvents.every((e) => e['title'] === 'Playwright verify'), `title-less updates must inherit known title, got ${JSON.stringify(toolEvents.map((e) => e['title']))}`);
    assert.ok(events.some((e) => e['type'] === 'cli_worker_acp_permission' && e['decision'] === 'allowed_once'), 'permission resolved with allow_once, never allow_always');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
