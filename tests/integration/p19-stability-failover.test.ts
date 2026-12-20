import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { RoleDefinition } from '../../dispatcher/core/types.js';
import type { WorkflowDefinitionRecord } from '../../dispatcher/core/workflow-platform-hook.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import {
  createWorkflowTestHarness,
  makeSha256,
  makeSyntheticCapabilityCandidate,
  type WorkflowTestHarness,
} from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P19 Track A Sprint 2: failover circuit breaker, soak resilience & SIGKILL crash recovery', () => {
  const dirsToClean: string[] = [];
  const serversToClose: http.Server[] = [];
  let harness: WorkflowTestHarness | null = null;

  afterEach(async () => {
    await harness?.cleanup();
    harness = null;
    for (const s of serversToClose.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    for (const d of dirsToClean.splice(0)) {
      await fsp.rm(d, { recursive: true, force: true });
    }
  });

  it('opens per-node circuit breaker on repeated probe failures, recovers on half-open, and respects data_policy=local_only during failover', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-cb-test-'));
    dirsToClean.push(tmpDir);

    let flakyHealthy = false;
    let flakyHits = 0;
    const makeInfoBody = (nodeId: string) =>
      JSON.stringify({
        node_id: nodeId,
        profile: 'pro',
        version: '0.4.13',
        pressure_level: 'normal',
        active_model_workers: 0,
        effective_model_limit: 4,
        active_tool_workers: 0,
        max_tool_workers: 4,
        queued_jobs: 0,
        max_queue_size: 32,
        backends_ok: true,
        capabilities: [],
        enabled_roles: ['coding/scout', 'general/tool_runner'],
        readonly_roles: ['coding/scout'],
        timestamp: new Date().toISOString(),
      });

    const startMockPeer = async (
      nodeId: string,
      handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
    ): Promise<string> => {
      const server = http.createServer(handler);
      serversToClose.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      return `http://127.0.0.1:${addr.port}`;
    };

    const flakyUrl = await startMockPeer('lan-flaky', (_req, res) => {
      flakyHits += 1;
      if (!flakyHealthy) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('backend overloaded');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeInfoBody('lan-flaky'));
    });

    const lanBackupUrl = await startMockPeer('lan-backup', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeInfoBody('lan-backup'));
    });

    const cloudUrl = await startMockPeer('cloud-fast', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(makeInfoBody('cloud-fast'));
    });

    const fed = new NodeFederationManager(path.join(tmpDir, 'nodes.yaml'), {
      localNodeId: 'hub-local',
      probeTtlMs: 10,
      circuitFailureThreshold: 2,
      circuitBaseCooldownMs: 30_000,
    });
    await fed.saveNode({
      id: 'lan-flaky',
      title: 'LAN Flaky',
      url: flakyUrl,
      trust_zone: 'private_lan',
      allow_private_http: true,
      priority: 50,
    });
    await fed.saveNode({
      id: 'lan-backup',
      title: 'LAN Backup',
      url: lanBackupUrl,
      trust_zone: 'private_lan',
      allow_private_http: true,
      priority: 10,
    });
    await fed.saveNode({
      id: 'cloud-fast',
      title: 'Public Cloud Fast',
      url: cloudUrl,
      trust_zone: 'public_cloud',
      allow_private_http: true,
      priority: 99,
    });

    // Two consecutive failures trip the circuit open
    const p1 = await fed.probeNode('lan-flaky', { forceRefresh: true });
    assert.equal(p1.online, false);
    assert.equal(p1.circuit?.state, 'closed');
    const p2 = await fed.probeNode('lan-flaky', { forceRefresh: true });
    assert.equal(p2.online, false);
    assert.equal(p2.circuit?.state, 'open');

    // Subsequent non-forced probe short-circuits immediately without hitting the peer
    const hitsBeforeShortCircuit = flakyHits;
    const p3 = await fed.probeNode('lan-flaky');
    assert.equal(p3.online, false);
    assert.match(p3.error ?? '', /^circuit_open:/);
    assert.equal(flakyHits, hitsBeforeShortCircuit, 'Open circuit must not issue network probes');

    // Local-only role fails over to private_lan backup (NEVER to higher-priority public_cloud!)
    const localOnlyRole = {
      id: 'coding/scout',
      name: 'scout',
      group: 'coding',
      adapter: 'generic_agent',
      data_policy: 'local_only',
      write_access: 'none',
      permission_tier: 'read',
      sandbox_profile: 'readonly_local_only',
    } as unknown as RoleDefinition;

    const picked = await fed.selectBestNodeForRole({
      role: localOnlyRole,
      localStats: {
        pressureLevel: 'critical',
        activeModelWorkers: 4,
        effectiveModelLimit: 4,
        activeToolWorkers: 0,
        maxToolWorkers: 4,
        queuedJobs: 10,
        backendsOk: false,
      },
    });
    assert.equal(picked.target, 'lan-backup', 'local_only role must failover to private_lan backup, never public_cloud');

    // When lan-flaky recovers, forceRefresh closes the circuit cleanly
    flakyHealthy = true;
    const recovered = await fed.probeNode('lan-flaky', { forceRefresh: true });
    assert.equal(recovered.online, true);
    assert.equal(recovered.circuit?.state, 'closed');
    assert.equal(recovered.circuit?.consecutiveFailures, 0);
  });

  it('handles concurrent multi-workflow soak with transient stage failures and bounded in-scope failover cleanly', async () => {
    harness = await createWorkflowTestHarness();
    const d = harness.dispatcher;
    const nowMs = Date.now();
    const nodeA = makeSyntheticCapabilityCandidate({ nodeId: 'soak-node-a', nowMs });
    const nodeB = makeSyntheticCapabilityCandidate({ nodeId: 'soak-node-b', nowMs });

    const soakDef: WorkflowDefinitionRecord = {
      schemaVersion: 1,
      workflowId: 'soak.resilience',
      name: 'Soak Resilience Pipeline',
      owner: 'platform',
      description: 'Concurrent fan-out/fan-in soak test with fault injection',
      tags: ['soak'],
      inputSchema: { fields: { seq: { type: 'number', required: true } } },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'execute', allowedTools: ['shell_exec'] },
      compatibility: {},
      placement: { scope: 'fleet_portable', strategy: 'per_stage' },
      maxParallel: 3,
      failurePolicy: 'stop',
      nodes: [
        { id: 's1', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' },
        { id: 's2', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' },
        { id: 's3', kind: 'worker_tool', dependsOn: ['s1', 's2'], toolName: 'shell_exec' },
      ],
      edges: [],
    };
    harness.publishWorkflow(soakDef, '1.0.0');

    const runs = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        d.startWorkflowRun('soak.resilience', {
          inputs: { seq: idx },
          placementCandidates: [nodeA, nodeB],
          maxStageAttempts: 2,
          stageIdempotencyOverrides: { s1: 'idempotent', s2: 'idempotent', s3: 'idempotent' },
          nowMs,
          stageExecutorOverride: async ({ node, attempt, assignedNodeId }) => {
            // Inject transient first-attempt failure on even runs' s2 stage
            if (idx % 2 === 0 && node.id === 's2' && attempt === 1) {
              return { status: 'failed', errorCode: 'injected_transient_fault', dispatchedToWorker: true };
            }
            return { status: 'succeeded', output: { seq: idx, stage: node.id, node: assignedNodeId } };
          },
        }),
      ),
    );

    const finished = await Promise.all(runs.map((r) => d.waitForWorkflowRun(r.runId, 15)));
    for (let i = 0; i < finished.length; i += 1) {
      assert.equal(finished[i]?.status, 'succeeded', `Soak run ${i} should succeed after bounded failover`);
      if (i % 2 === 0) {
        assert.equal(finished[i]?.snapshot.placementSnapshot.reassignmentHistory.length, 1);
      }
    }
  });

  it('recovers SQLite WAL, queued tasks, and in-flight P15 workflows safely after abrupt SIGKILL without replaying dispatched stages', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-sigkill-recovery-'));
    dirsToClean.push(tmpDir);
    const dbPath = path.join(tmpDir, 'state.sqlite');
    const runsDir = path.join(tmpDir, 'runs');
    const stateStoreModule = path.resolve(PROJECT_ROOT, 'dist', 'dispatcher', 'core', 'state-store.js');

    // Child script opens SQLite WAL StateStore, persists active task + in-flight P15 workflow + artifact,
    // signals READY on stdout, then waits to be abruptly terminated by SIGKILL (no store.close()!).
    const childCode = `
      import { StateStore } from ${JSON.stringify(stateStoreModule)};
      const store = new StateStore(${JSON.stringify(dbPath)}, ${JSON.stringify(runsDir)});
      store.createTask({
        runId: 'run_sigkill_task_1',
        batchId: null,
        role: 'general/tool_runner',
        task: 'Interrupted task before SIGKILL',
        requestJson: JSON.stringify({ role: 'general/tool_runner', task: 'Interrupted task before SIGKILL' }),
        affinityKey: 'base:tool_runner:live',
        priority: 0,
        maxRetries: 1,
        timeoutSeconds: 60,
        sourceWorkspace: ${JSON.stringify(PROJECT_ROOT)},
      });
      store.transitionStatus('run_sigkill_task_1', 'running');
      const now = new Date().toISOString();
      store.createWorkflowRun({
        runId: 'wfr_sigkill_1',
        workflowId: 'crash.wf',
        pinnedVersion: '1.0.0',
        tenantId: null,
        traceId: 'tr_sigkill_1',
        parentRunId: null,
        status: 'running',
        inputs: { x: 1 },
        snapshot: {
          schemaVersion: 1,
          runId: 'wfr_sigkill_1',
          workflowId: 'crash.wf',
          pinnedVersion: '1.0.0',
          definitionHash: ${JSON.stringify(makeSha256('def'))},
          definition: {
            schemaVersion: 1, workflowId: 'crash.wf', name: 'Crash WF', owner: 'platform',
            description: 'Crash test', tags: [], inputSchema: { fields: {} }, outputSchema: { fields: {} },
            permissionRequirements: { maxTier: 'execute' }, compatibility: {},
            placement: { scope: 'fleet_portable', strategy: 'per_stage' }, maxParallel: 1, failurePolicy: 'stop',
            nodes: [
              { id: 'stage_dispatched', kind: 'worker_tool', dependsOn: [], toolName: 'shell_exec' },
              { id: 'stage_pending', kind: 'worker_tool', dependsOn: ['stage_dispatched'], toolName: 'shell_exec' },
            ],
            edges: [],
          },
          stageBindings: [],
          placementSnapshot: {
            scope: 'fleet_portable', strategy: 'per_stage',
            resolution: { ok: true, strategy: 'per_stage', scope: 'fleet_portable', evaluatedAt: now, stages: [], issues: [] },
            stageAssignments: [
              { nodeId: 'stage_dispatched', assignedNodeId: 'local', reason: 'init', assignedAt: now },
              { nodeId: 'stage_pending', assignedNodeId: 'local', reason: 'init', assignedAt: now },
            ],
            reassignmentHistory: [],
          },
          createdAt: now,
          snapshotHash: ${JSON.stringify(makeSha256('snap'))},
        },
        stages: {
          stage_dispatched: {
            nodeId: 'stage_dispatched', kind: 'worker_tool', status: 'running', assignedNodeId: 'local',
            taskRunId: 'run_sigkill_task_1', childWorkflowRunId: null, attempts: 1, reworkCount: 0,
            dispatchedToWorker: true, output: null, summary: null, errorCode: null, errorMessage: null,
            artifactIds: [], startedAt: now, finishedAt: null,
          },
          stage_pending: {
            nodeId: 'stage_pending', kind: 'worker_tool', status: 'pending', assignedNodeId: 'local',
            taskRunId: null, childWorkflowRunId: null, attempts: 0, reworkCount: 0,
            dispatchedToWorker: false, output: null, summary: null, errorCode: null, errorMessage: null,
            artifactIds: [], startedAt: null, finishedAt: null,
          },
        },
        outputs: null, errorCode: null, errorMessage: null, createdAt: now, updatedAt: now, finishedAt: null,
      });
      store.putWorkflowArtifact({
        schemaVersion: 1,
        artifactId: 'art_sigkill_1',
        role: 'input',
        uri: 'kdk://inputs/source.bin',
        sha256: ${JSON.stringify(makeSha256('payload'))},
        sizeBytes: 128,
        mimeType: 'application/octet-stream',
        producer: { nodeId: 'local', workerToolName: 'seed' },
        workflowId: 'crash.wf',
        runId: 'wfr_sigkill_1',
        stageId: 'stage_dispatched',
        version: 1,
        retentionClass: 'standard',
        tenantId: 'default',
        dataPolicy: 'local_only',
        trustZone: 'private_lan',
        parentArtifactIds: [],
        validationEvidenceIds: [],
        createdAt: now,
      });
      process.stdout.write('READY\\n');
      setInterval(() => {}, 1000);
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
      let buf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('READY')) resolve();
      });
      child.once('exit', (code) => reject(new Error(`Child exited prematurely with code ${code}`)));
    });
    // Abrupt SIGKILL crash!
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));

    // Verify SQLite WAL integrity directly
    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    const integrity = rawDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
    assert.equal(integrity.integrity_check, 'ok');
    rawDb.close();

    // Reopen through KestrelDockDispatcher.init() and confirm fail-closed recovery without replay
    const baseConfig = loadConfig({ projectRoot: PROJECT_ROOT });
    const paths = {
      ...baseConfig.paths,
      userDataDir: tmpDir,
      runsDir,
      workspacesDir: path.join(tmpDir, 'workspaces'),
      sqliteDb: dbPath,
    };
    const dispatcher = new KestrelDockDispatcher(
      { projectRoot: PROJECT_ROOT },
      {
        config: { ...baseConfig, paths },
        stateStore: new StateStore(dbPath, runsDir),
        platform: createGenericPlatformProvider(),
        executionFabric: new ProAgentExecutionFabric(),
        workflowPlatform: new ProWorkflowPlatformEngine(),
      },
    );
    try {
      const initRes = await dispatcher.init();
      assert.ok(initRes.recoveredRunIds.includes('run_sigkill_task_1'));
      assert.equal(initRes.recoveredWorkflows, 1);

      const recoveredTask = dispatcher.getTask('run_sigkill_task_1');
      assert.equal(recoveredTask?.status, 'failed');
      assert.equal(recoveredTask?.error?.code, 'dispatcher_restarted');

      const recoveredWf = dispatcher.getWorkflowRun('wfr_sigkill_1');
      assert.equal(recoveredWf?.status, 'partial');
      assert.equal(recoveredWf?.stages['stage_dispatched']?.status, 'unknown_dispatch_outcome');
      assert.equal(recoveredWf?.stages['stage_pending']?.status, 'pending');

      const recoveredArt = dispatcher.getWorkflowArtifact('art_sigkill_1');
      assert.equal(recoveredArt?.sha256, makeSha256('payload'));
    } finally {
      dispatcher.shutdown();
    }
  });
});
