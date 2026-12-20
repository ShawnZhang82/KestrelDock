import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { ToolWorkerAdapter } from '../../dispatcher/adapters/tool-worker.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Stability regression fixes', () => {
  it('coalesces concurrent probeNode calls into a single /federation/info request', async () => {
    let hitCount = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/federation/info') {
        hitCount += 1;
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              node_id: 'peer-a',
              profile: 'test',
              version: '0.6.0',
              protocol: { min: 1, max: 1 },
              pressure_level: 'normal',
              active_model_workers: 0,
              effective_model_limit: 2,
              active_tool_workers: 0,
              max_tool_workers: 4,
              queued_jobs: 0,
              max_queue_size: 16,
              backends_ok: true,
              capabilities: [],
              enabled_roles: ['general/tool_runner'],
              readonly_roles: ['general/tool_runner'],
              timestamp: new Date().toISOString(),
            }),
          );
        }, 60);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const tmpDir = makeTempDir('kdk-fed-coalesce-');
    try {
      const fed = new NodeFederationManager(path.join(tmpDir, 'nodes.yaml'), {
        localNodeId: 'hub-test',
        probeTtlMs: 5000,
      });
      await fed.saveNode({
        id: 'peer-a',
        url: `http://127.0.0.1:${addr.port}`,
        token: 'test-token',
        enabled: true,
        trust_zone: 'private_lan',
      });

      const results = await Promise.all([
        fed.probeNode('peer-a'),
        fed.probeNode('peer-a'),
        fed.probeNode('peer-a'),
        fed.probeNode('peer-a'),
        fed.probeNode('peer-a'),
      ]);

      assert.equal(hitCount, 1, 'concurrent probeNode calls should share a single in-flight request');
      for (const r of results) {
        assert.equal(r.online, true);
        assert.equal(r.info?.node_id, 'peer-a');
      }
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects aborted tool_worker shell_exec instead of resolving as succeeded', async () => {
    const tmpDir = makeTempDir('kdk-tool-abort-');
    const stateStore = new StateStore(path.join(tmpDir, 'state.db'), path.join(tmpDir, 'runs'));
    try {
      const adapter = new ToolWorkerAdapter(stateStore);
      const runId = 'run_abort_test_1';
      stateStore.createTask({
        runId,
        batchId: null,
        role: 'general/tool_runner',
        task: 'sleep 10',
        requestJson: '{}',
        sourceWorkspace: tmpDir,
        affinityKey: 'test',
        priority: 0,
        timeoutSeconds: 10,
        maxRetries: 0,
      });

      const controller = new AbortController();
      const role = {
        id: 'general/tool_runner',
        name: 'general/tool_runner',
        adapter: 'tool_worker',
        permission_tier: 'execute',
        tools: ['shell_exec'],
      } as unknown as RoleDefinition;

      setTimeout(() => controller.abort(), 150);

      await assert.rejects(
        () =>
          adapter.execute({
            runId,
            role,
            request: {
              role: 'general/tool_runner',
              task: 'sleep 10',
              inputs: { tool: 'shell_exec', tool_args: { command: 'sleep 10 && echo never' } },
            },
            workspace: {
              workdir: tmpDir,
              sourceWorkspace: tmpDir,
              isWorktree: false,
              isDirty: false,
              baseRevision: 'HEAD',
            },
            signal: controller.signal,
            timeoutMs: 10000,
            onEvent: () => undefined,
          } as any),
        /aborted/i,
      );
    } finally {
      stateStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('syncExternalUsage populates zero agent_checkpoint counters without double-counting', () => {
    const fabric = new ProAgentExecutionFabric();
    const role = {
      id: 'coding/scout',
      name: 'coding/scout',
      adapter: 'pi_worker',
      write_access: 'none',
      data_policy: 'local_only',
      permission_tier: 'read',
      sandbox_profile: 'readonly_local_only',
      timeout_seconds: 120,
      max_turns: 20,
      max_retries: 0,
      idempotent: true,
      tools: ['fs_read'],
    } as unknown as RoleDefinition;
    const contract = fabric.resolveAndFreezeContract({
      role,
      legacyRequest: { role: 'coding/scout', task: 'Inspect package.json' },
      defaultContractId: 'ctr_sync_test',
    });
    assert.equal(contract.ok, true);
    if (!contract.ok) return;

    const session = fabric.createRuntimeSession({
      runId: 'run_sync_test',
      contractRecord: contract.record,
      role,
      timeoutSeconds: 120,
      startedAtMs: 1000,
    });
    session.transition('running');
    session.syncExternalUsage?.({ turns: 2, toolCalls: 3, tokens: 1200, outputBytes: 512 }, 500);
    const cp1 = session.getCheckpoint(500);
    assert.equal(cp1.turnsUsed, 2);
    assert.equal(cp1.toolCallsUsed, 3);
    assert.equal(cp1.tokensUsed, 1200);
    assert.equal(cp1.outputBytesUsed, 512);

    // Calling syncExternalUsage again must NOT double-count non-zero counters
    session.syncExternalUsage?.({ turns: 2, toolCalls: 3, tokens: 1200, outputBytes: 512 }, 600);
    const cp2 = session.getCheckpoint(600);
    assert.equal(cp2.turnsUsed, 2);
    assert.equal(cp2.toolCallsUsed, 3);
    assert.equal(cp2.tokensUsed, 1200);
    assert.equal(cp2.outputBytesUsed, 512);
  });
});
