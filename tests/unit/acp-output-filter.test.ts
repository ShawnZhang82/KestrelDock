import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { extractAcpSessionUpdateText } from '../../dispatcher/core/acp-utils.js';
import { CliWorkerAdapter } from '../../dispatcher/adapters/cli-worker.js';
import { WorkerRegistry } from '../../dispatcher/core/worker-registry.js';
import type { StateStore } from '../../dispatcher/core/state-store.js';
import type { WorkerExecutionContext } from '../../dispatcher/core/types.js';

test('extractAcpSessionUpdateText only extracts agent_message_chunk (ignores thoughts and non-message updates)', () => {
  assert.equal(
    extractAcpSessionUpdateText({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THINKING' } }),
    '',
  );
  assert.equal(
    extractAcpSessionUpdateText({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'USER' } }),
    '',
  );
  assert.equal(
    extractAcpSessionUpdateText({ sessionUpdate: 'tool_call', content: { text: 'TOOL' } }),
    '',
  );
  assert.equal(
    extractAcpSessionUpdateText({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } }),
    'OK',
  );
  assert.equal(
    extractAcpSessionUpdateText({
      sessionUpdate: 'agent_message_chunk',
      content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }],
    }),
    'AB',
  );
  // Backward compatibility for minimal clients/mocks omitting sessionUpdate field
  assert.equal(extractAcpSessionUpdateText({ content: { type: 'text', text: 'legacy' } }), 'legacy');
});

test('ACP task execution and live smoke test exclude thought chunks from final answer text', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-acp-filter-'));
  try {
    const runDir = path.join(dir, 'run');
    await fsp.mkdir(runDir, { recursive: true });
    const mockAcpExec = path.join(dir, 'mock-acp-thoughts.mjs');
    fs.writeFileSync(
      mockAcpExec,
      [
        "import readline from 'node:readline';",
        "if (process.argv.includes('--version')) { console.log('mock-acp 1.0.0'); process.exit(0); }",
        "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
        "rl.on('line', (line) => {",
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'MockACP', version: '1.0.0' } } }));",
        "  } else if (msg.method === 'session/new') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess_f', modes: { currentModeId: 'default', availableModes: [{ id: 'plan' }, { id: 'auto' }] } } }));",
        "  } else if (msg.method === 'session/set_mode') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));",
        "  } else if (msg.method === 'session/prompt') {",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_f', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'We need think carefully. ' } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_f', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo-user' } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_f', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } }));",
        "    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));",
        "  }",
        "});",
      ].join('\n'),
      'utf8',
    );

    const reg = new WorkerRegistry(path.join(dir, 'workers.yaml'));
    await reg.saveWorker({
      id: 'acp_thoughts',
      title: 'ACP Thoughts',
      command: process.execPath,
      args: [mockAcpExec],
      protocol: 'acp',
      auth_check: { acp_args: [mockAcpExec] },
      network_policy: 'allow_egress',
      use_os_sandbox: false,
      fallback_to_builtin: false,
    });

    const fakeStateStore = {
      writeArtifact: async (_runId: string, name: string, content: string) => ({
        name,
        relativePath: name,
        mimeType: 'text/markdown',
        sizeBytes: content.length,
        sha256: '0'.repeat(64),
      }),
    } as unknown as StateStore;
    const adapter = new CliWorkerAdapter(fakeStateStore, reg, { gracefulKillMs: 300 });
    const out = await adapter.execute({
      runId: 'run_acp_filter',
      prePipelineSummaryText: '',
      role: {
        id: 'coding/writer',
        group: 'coding',
        name: 'writer',
        description: 'test',
        enabled: true,
        adapter: 'cli_worker',
        worker_id: 'acp_thoughts',
        allowed_workers: ['acp_thoughts'],
        capability: null,
        data_policy: 'cloud_allowed',
        soulPath: '',
        soulContent: 'You are a test agent.',
        skills: [],
        skillContents: [],
        loadedSkills: [],
        skillMode: 'explicit_only',
        tools: [],
        mcp_tools: [],
        sandbox_profile: 'readonly_local_only',
        write_access: 'worktree_isolated',
        permission_tier: 'write',
        allow_nested_subagents: false,
        idempotent: true,
        max_retries: 0,
        timeout_seconds: 20,
        max_turns: 1,
        result_schema: '',
        source: 'builtin',
        groupEnabled: true,
      },
      request: { role: 'coding/writer', task: 'Reply OK', inputs: {} },
      workspace: { workdir: dir, repoRoot: dir, isWorktree: false },
      runDir,
      platform: {},
      signal: new AbortController().signal,
      onEvent: () => {},
      onPid: () => {},
    } as unknown as WorkerExecutionContext);
    assert.equal(out.rawText, 'OK', `expected clean answer without thought/user-echo leak, got: ${JSON.stringify(out.rawText)}`);

    const live = await reg.liveSmokeTestWorker('acp_thoughts');
    assert.equal(live.ok && live.liveOk, true, `live failed: ${live.error}`);
    assert.equal(live.liveOutputPreview, 'OK', `expected clean smoke output, got: ${JSON.stringify(live.liveOutputPreview)}`);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
