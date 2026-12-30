import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GenericAgentAdapter } from '../../dispatcher/adapters/generic-agent.js';
import { GENERAL_ASSISTANT_DEFAULT_SOUL } from '../../dispatcher/core/agent-effective-config.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

function makeTmp(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-gfp-'));
  const store = {
    getTask: () => null,
    appendMetricSamples: () => {},
    writeArtifact: async (_runId: string, name: string) => ({ name, relativePath: `artifacts/${name}`, sizeBytes: 10, sha256: 'x', mimeType: 'text/markdown' }),
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, store };
}

async function runCapture(t: test.TestContext, withDelegation: boolean) {
  const { dir, store } = makeTmp(t);
  const systemPrompts: string[] = [];
  const backend = {
    name: 'mock', isLocal: true,
    chatCompletion: async (req: { messages?: Array<{ role: string; content?: string }> }) => {
      const sys = req.messages?.find((m) => m.role === 'system')?.content ?? '';
      systemPrompts.push(String(sys));
      return {
        content: JSON.stringify({ summary: 'ok' }), toolCalls: [],
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, model: 'mock', finishReason: 'stop',
      };
    },
  };
  const adapter = new GenericAgentAdapter(store as never);
  await adapter.execute({
    runId: withDelegation ? 'run_gfp_del' : 'run_gfp_nodel',
    role: {
      id: 'general/researcher', name: 'researcher', group: 'general', description: 'r',
      permission_tier: 'read', data_policy: 'local_only', capability: 'general_research',
      max_turns: 4, soulContent: '你是自定义新人助手人设（非旺财专属人设）。', skillContents: [], tools: [], mcp_tools: [], skills: [], enabled: true,
    } as unknown as RoleDefinition,
    request: { role: 'general/researcher', task: 'test' },
    workspace: { workdir: dir, mode: 'read_only', baseRevision: 'HEAD', isDirty: false, cleanup: async () => {} } as never,
    runDir: dir, artifactsDir: dir, prePipelineArtifacts: [], prePipelineSummaryText: '',
    backend,
    capability: { capability: 'general_research', backend: 'mock', model_id: 'mock-model', adapter: 'generic_agent', reasoning_mode: 'off', max_context_tokens: 32768, max_output_tokens: 2048 } as never,
    structuredOutputMode: 'json_schema',
    resultSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    ...(withDelegation
      ? {
          delegation: {
            delegateSubtask: async () => ({ ok: true, decision: 'approved' as const }),
            proposeFileWrite: async () => ({ ok: true, decision: 'proposed' as const, proposalId: 'sp_mock' }),
          },
          delegationSubagentsOnly: true,
          delegationCandidates: [],
        }
      : {}),
    timeoutMs: 30_000,
    signal: new AbortController().signal,
    onPid: () => {},
    onEvent: () => {},
  } as never);
  return systemPrompts[0] ?? '';
}

test('custom-soul assistant with delegation receives universal file card and propose_file_write prompt rules', async (t) => {
  const sys = await runCapture(t, true);
  assert.ok(sys.includes('自定义新人助手人设（非旺财专属人设）'), 'custom SOUL must remain intact');
  assert.ok(!sys.includes(GENERAL_ASSISTANT_DEFAULT_SOUL), 'test must exercise non-旺财 custom soul path');
  assert.match(sys, /propose_file_write/);
  assert.match(sys, /tool_runner.*zero-model|zero-model.*tool_runner/i);
  assert.match(sys, /Keep reasoning focused and concise/);
  assert.match(sys, /in backticks/i);
  assert.match(sys, /file cards/i);
});

test('assistant without delegation still gets backtick file card rule but not propose_file_write tool instruction', async (t) => {
  const sys = await runCapture(t, false);
  assert.ok(sys.includes('自定义新人助手人设（非旺财专属人设）'));
  assert.match(sys, /in backticks/i);
  assert.doesNotMatch(sys, /prefer calling `propose_file_write`|always prefer `propose_file_write`|调用 `propose_file_write`/i);
});
