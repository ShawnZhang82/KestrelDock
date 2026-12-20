/**
 * P15.6 Reusable Workflow Test Harness.
 *
 * Provides synthetic P13.7 NodeCapabilitySnapshotV1 fixtures, isolated Pro
 * Dispatcher + Web server environments, workflow publishing helpers, and
 * golden structural assertions for deterministic workflow testing.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../dispatcher/core/config.js';
import { KestrelDockDispatcher } from '../../dispatcher/core/dispatcher.js';
import type { NodeCapabilityMatchCandidateV1 } from '../../dispatcher/core/node-capability-matching.js';
import {
  NODE_CAPABILITY_PROBE_VERSION,
  NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION,
  type NodeCapabilityFactV1,
  type NodeCapabilitySnapshotV1,
} from '../../dispatcher/core/node-capabilities.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type {
  PersistedWorkflowRunRecord,
  WorkflowDefinitionRecord,
  WorkflowRunStatusRecord,
  WorkflowStageStatusRecord,
} from '../../dispatcher/core/workflow-platform-hook.js';
import { createGenericPlatformProvider } from '../../dispatcher/platforms/generic.js';
import { ProAgentExecutionFabric } from '../../dispatcher/pro/agent-execution-fabric.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { KestrelDockWebServer } from '../../dispatcher/web/server.js';

export const HARNESS_PROJECT_ROOT = path.resolve(process.cwd());

export function makeSyntheticCapabilityCandidate(input: {
  nodeId: string;
  os?: 'linux' | 'darwin' | 'win32';
  arch?: 'x64' | 'arm64';
  gpu?: boolean;
  gpuVendor?: 'nvidia' | 'apple' | 'amd' | 'intel';
  cpuCores?: number;
  freeMemoryBytes?: number;
  availableDiskBytes?: number;
  models?: string[];
  tools?: string[];
  roles?: string[];
  stale?: boolean;
  offline?: boolean;
  nowMs?: number;
}): NodeCapabilityMatchCandidateV1 {
  if (input.offline) {
    return {
      nodeId: input.nodeId,
      unavailableReasonCode: 'node_offline',
    };
  }
  const nowMs = input.nowMs ?? Date.now();
  const capturedAtMs = input.stale ? nowMs - 10 * 60 * 1000 : nowMs;
  const collectedAt = new Date(capturedAtMs).toISOString();
  const expiresAt = new Date(capturedAtMs + 5 * 60 * 1000).toISOString();
  const dynamicExpiresAt = new Date(capturedAtMs + 60 * 1000).toISOString();
  const tools = input.tools ?? ['shell_exec', 'fs_read'];
  const models = input.models ?? ['qwen3-32b'];

  const capabilities: NodeCapabilityFactV1[] = [
    {
      key: 'platform.os',
      temporalClass: 'static',
      unit: 'none',
      value: input.os ?? 'linux',
      evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt },
    },
    {
      key: 'platform.architecture',
      temporalClass: 'static',
      unit: 'none',
      value: input.arch ?? 'x64',
      evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt },
    },
    {
      key: 'cpu.logical_cores',
      temporalClass: 'static',
      unit: 'cores',
      value: input.cpuCores ?? 8,
      evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt },
    },
    {
      key: 'memory.available_bytes',
      temporalClass: 'dynamic',
      unit: 'bytes',
      value: input.freeMemoryBytes ?? 16 * 1024 ** 3,
      evidence: { state: 'probed', source: 'node_probe', observedAt: collectedAt, expiresAt: dynamicExpiresAt },
    },
    {
      key: 'storage.available_bytes',
      temporalClass: 'dynamic',
      unit: 'bytes',
      value: input.availableDiskBytes ?? 100 * 1024 ** 3,
      evidence: { state: 'probed', source: 'storage_probe', observedAt: collectedAt, expiresAt: dynamicExpiresAt },
    },
    {
      key: 'gpu.present',
      temporalClass: 'static',
      unit: 'none',
      value: input.gpu === true,
      evidence: { state: 'verified', source: 'verification_probe', observedAt: collectedAt, expiresAt },
    },
    ...tools.map((t): NodeCapabilityFactV1 => ({
      key: `tool.${t.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}.available`,
      temporalClass: 'static',
      unit: 'none',
      value: true,
      evidence: { state: 'verified', source: 'verification_probe', observedAt: collectedAt, expiresAt },
    })),
    ...models.map((m): NodeCapabilityFactV1 => ({
      key: `model.${m.replace(/[^a-z0-9_-]/gi, '_').toLowerCase()}.available`,
      temporalClass: 'dynamic',
      unit: 'none',
      value: true,
      evidence: { state: 'probed', source: 'backend_health', observedAt: collectedAt, expiresAt: dynamicExpiresAt },
    })),
  ];

  const snapshot: NodeCapabilitySnapshotV1 = {
    schemaVersion: NODE_CAPABILITY_SNAPSHOT_SCHEMA_VERSION,
    node: { id: input.nodeId, trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.4.13', probeVersion: NODE_CAPABILITY_PROBE_VERSION },
    collectedAt,
    expiresAt,
    freshnessTtlMs: 5 * 60 * 1000,
    capabilities,
  };

  return { nodeId: input.nodeId, snapshot };
}

export function makeSha256(seed: string): string {
  return crypto.createHash('sha256').update(seed).digest('hex');
}

export interface WorkflowTestHarness {
  tmpDir: string;
  sqliteDb: string;
  runsDir: string;
  gatewayFile: string;
  dispatcher: KestrelDockDispatcher;
  web: KestrelDockWebServer | null;
  baseUrl: string;
  publishWorkflow(def: WorkflowDefinitionRecord, version: string, tenantId?: string | null): void;
  reopenDispatcher(): Promise<KestrelDockDispatcher>;
  assertGoldenRun(
    run: PersistedWorkflowRunRecord,
    expected: {
      status: WorkflowRunStatusRecord;
      pinnedVersion: string;
      stageStatuses: Record<string, WorkflowStageStatusRecord>;
      allowedNodes?: readonly string[];
    },
  ): void;
  cleanup(): Promise<void>;
}

export async function createWorkflowTestHarness(
  options: { startWeb?: boolean; allowRemote?: boolean } = {},
): Promise<WorkflowTestHarness> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kestreldock-p15-harness-'));
  const baseConfig = loadConfig({ projectRoot: HARNESS_PROJECT_ROOT });
  const paths = {
    ...baseConfig.paths,
    userDataDir: tmpDir,
    runsDir: path.join(tmpDir, 'runs'),
    outputsDir: path.join(tmpDir, 'outputs'),
    conversationsDir: path.join(tmpDir, 'conversations'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    nodesFile: path.join(tmpDir, 'nodes.yaml'),
    gatewayFile: path.join(tmpDir, 'gateway.yaml'),
    sqliteDb: path.join(tmpDir, 'state.sqlite'),
  };

  const buildDispatcher = () =>
    new KestrelDockDispatcher(
      { projectRoot: HARNESS_PROJECT_ROOT },
      {
        config: { ...baseConfig, paths },
        stateStore: new StateStore(paths.sqliteDb, paths.runsDir),
        platform: createGenericPlatformProvider(),
        executionFabric: new ProAgentExecutionFabric(),
        workflowPlatform: new ProWorkflowPlatformEngine(),
      },
    );

  let dispatcher = buildDispatcher();
  await dispatcher.init();

  let web: KestrelDockWebServer | null = null;
  let baseUrl = '';
  if (options.startWeb) {
    web = new KestrelDockWebServer(dispatcher, {
      host: '127.0.0.1',
      port: 0,
      allowRemote: options.allowRemote === true,
    });
    baseUrl = (await web.start()).url;
  }

  return {
    tmpDir,
    sqliteDb: paths.sqliteDb,
    runsDir: paths.runsDir,
    gatewayFile: paths.gatewayFile,
    get dispatcher() {
      return dispatcher;
    },
    web,
    baseUrl,
    publishWorkflow(def, version, tenantId = null) {
      dispatcher.createWorkflowDraft(def, version, { tenantId, actor: 'harness' });
      dispatcher.validateWorkflowVersion(def.workflowId, version, { tenantId: tenantId ?? undefined, actor: 'harness' });
      dispatcher.publishWorkflowVersion(def.workflowId, version, {
        allowBreakingUpgrade: true,
        tenantId: tenantId ?? undefined,
        actor: 'harness',
      });
    },
    async reopenDispatcher() {
      dispatcher.shutdown();
      dispatcher = buildDispatcher();
      await dispatcher.init();
      return dispatcher;
    },
    assertGoldenRun(run, expected) {
      assert.equal(run.status, expected.status, `Expected workflow status ${expected.status}, got ${run.status} (${run.errorCode ?? ''})`);
      assert.equal(run.pinnedVersion, expected.pinnedVersion);
      assert.match(run.snapshot.snapshotHash, /^[a-f0-9]{64}$/);
      assert.match(run.snapshot.definitionHash, /^[a-f0-9]{64}$/);
      for (const [stageId, expectedStageStatus] of Object.entries(expected.stageStatuses)) {
        assert.equal(
          run.stages[stageId]?.status,
          expectedStageStatus,
          `Stage '${stageId}' expected '${expectedStageStatus}', got '${run.stages[stageId]?.status}'`,
        );
      }
      if (expected.allowedNodes) {
        const allowSet = new Set(expected.allowedNodes);
        for (const a of run.snapshot.placementSnapshot.stageAssignments) {
          assert.ok(
            allowSet.has(a.assignedNodeId),
            `Stage '${a.nodeId}' assigned to out-of-scope node '${a.assignedNodeId}'`,
          );
        }
      }
    },
    async cleanup() {
      await web?.close();
      dispatcher.shutdown();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    },
  };
}
