import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { runDeterministicTool } from '../../dispatcher/adapters/tool-worker.js';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { computeCustomToolSha256, CustomToolRegistry } from '../../dispatcher/core/custom-tools.js';
import { validateNodeCapabilitySnapshotV1, type NodeCapabilitySnapshotV1 } from '../../dispatcher/core/node-capabilities.js';
import type { NodeCapabilityMatchCandidateV1 } from '../../dispatcher/core/node-capability-matching.js';
import { probeLocalRuntimeDependencies } from '../../dispatcher/core/node-capability-probes.js';
import { buildNodeCapabilitySnapshotFromSources } from '../../dispatcher/core/node-capability-sources.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { DETERMINISTIC_TOOL_PERMISSIONS, PolicyViolationError } from '../../dispatcher/core/policy.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import type { BackendHealth } from '../../dispatcher/core/types.js';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { WorkflowPlatformCoordinator } from '../../dispatcher/core/workflow-coordinator.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { resolveWorkflowPlacementV1, type WorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const ISO_NOW = new Date(NOW).toISOString();
const ISO_EXP = new Date(NOW + 60_000).toISOString();

function fact(key: string, value: string | number | boolean | string[], unit: 'none' | 'count' = 'none') {
  return {
    key,
    temporalClass: 'dynamic' as const,
    value,
    unit,
    evidence: {
      state: 'declared' as const,
      source: 'federation_claim' as const,
      observedAt: ISO_NOW,
      expiresAt: ISO_EXP,
    },
  };
}

function makeSnapshot(nodeId: string, capabilities: NodeCapabilitySnapshotV1['capabilities']): NodeCapabilitySnapshotV1 {
  return {
    schemaVersion: 1,
    node: { id: nodeId, trustZone: 'private_lan' },
    producer: { name: 'kestreldock', version: '0.7.5', probeVersion: '1.0.0' },
    collectedAt: ISO_NOW,
    expiresAt: ISO_EXP,
    freshnessTtlMs: 60_000,
    capabilities,
  };
}

describe('P24 Adaptive Role-Readiness Placement & Federated Tool Collaboration', () => {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  async function mkTmp(prefix: string): Promise<string> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  }

  it('P24.1a: computes bound-backend active_state=ready when unbound local_primary is offline while preserving legacy degraded summary', () => {
    const backends: BackendHealth[] = [
      { backend: 'local_primary', driver: 'llamacpp_openai', baseUrl: 'http://127.0.0.1:8080', latencyMs: 0, models: [], ok: false, error: 'ECONNREFUSED' },
      { backend: 'nvidia_nim', driver: 'openai_compat', baseUrl: 'https://integrate.api.nvidia.com/v1', latencyMs: 21, models: ['qwen/qwen3'], ok: true },
    ];
    const health = buildNodeWorkerHealthProfile({
      backends,
      roles: [
        { id: 'copywriting/drafter', enabled: true, adapter: 'generic_agent', capability: 'copywriting' },
        { id: 'data-analysis/analyst', enabled: true, adapter: 'generic_agent', capability: 'analysis' },
        { id: 'general/tool_runner', enabled: true, adapter: 'tool_worker', capability: null },
      ],
      capabilityBindings: {
        copywriting: { backend: 'nvidia_nim' },
        analysis: { backend: 'nvidia_nim' },
      },
      scheduler: {
        activeModel: 0,
        effectiveModelLimit: 4,
        activeTool: 0,
        activeToolLimit: 4,
        queuedTotal: 0,
        maxQueueSize: 20,
      },
      sampledAt: ISO_NOW,
    });

    // Legacy monitoring stays degraded so partial outages remain visible
    assert.equal(health.state, 'degraded');
    assert.equal(health.backend_summary.state, 'degraded');
    assert.equal(health.backend_summary.configured, 2);
    assert.equal(health.backend_summary.ready, 1);
    assert.equal(health.backend_summary.unavailable, 1);

    // P24.1 active bound-backend health is ready
    assert.equal(health.backend_summary.active_state, 'ready');
    assert.equal(health.backend_summary.bound_configured, 1);
    assert.equal(health.backend_summary.bound_ready, 1);
    assert.equal(health.backend_summary.bound_unavailable, 0);

    // Emitted into P13.7 capability snapshot and passes schema validation
    const snapshot = buildNodeCapabilitySnapshotFromSources({
      sourceMode: 'local',
      nodeId: 'tokyo-vps',
      trustZone: 'public_cloud',
      producerVersion: '0.7.5',
      probeVersion: '1.0.0',
      collectedAt: ISO_NOW,
      workerHealth: health,
    });
    assert.equal(validateNodeCapabilitySnapshotV1(snapshot), true);
    assert.equal(snapshot.capabilities.find((f) => f.key === 'backend.summary.health')?.value, 'degraded');
    assert.equal(snapshot.capabilities.find((f) => f.key === 'backend.summary.active_health')?.value, 'ready');
    assert.equal(snapshot.capabilities.find((f) => f.key === 'backend.summary.ready_count')?.value, 1);
  });

  it('P24.1b: resolves heterogeneous fleet_portable per_stage placement by roleId readiness + custom tool deps and emits backendSummaryHint', () => {
    const toolSha = computeCustomToolSha256('#!/usr/bin/env bash\necho render\n');
    const tokyoSnap = makeSnapshot('tokyo-vps', [
      fact('backend.summary.health', 'degraded'),
      fact('backend.summary.active_health', 'ready'),
      fact('backend.summary.ready_count', 1, 'count'),
      fact('worker.role.copywriting_drafter.readiness', 'ready'),
      fact('worker.role.data-analysis_analyst.readiness', 'ready'),
      fact('worker.role.general_tool_runner.readiness', 'ready'),
      {
        key: 'binary.ffmpeg.available',
        temporalClass: 'static',
        value: false,
        unit: 'none',
        evidence: { state: 'declared', source: 'federation_claim', observedAt: ISO_NOW, expiresAt: ISO_EXP },
      },
      {
        key: 'font.cjk.available',
        temporalClass: 'static',
        value: false,
        unit: 'none',
        evidence: { state: 'declared', source: 'federation_claim', observedAt: ISO_NOW, expiresAt: ISO_EXP },
      },
    ]);
    const hubSnap = makeSnapshot('kdk-hub', [
      fact('backend.summary.health', 'unavailable'),
      fact('backend.summary.active_health', 'unavailable'),
      fact('backend.summary.ready_count', 0, 'count'),
      fact('worker.role.copywriting_drafter.readiness', 'unavailable'),
      fact('worker.role.data-analysis_analyst.readiness', 'unavailable'),
      fact('worker.role.general_tool_runner.readiness', 'ready'),
      {
        key: 'binary.ffmpeg.available',
        temporalClass: 'static',
        value: true,
        unit: 'none',
        evidence: { state: 'declared', source: 'federation_claim', observedAt: ISO_NOW, expiresAt: ISO_EXP },
      },
      {
        key: 'font.cjk.available',
        temporalClass: 'static',
        value: true,
        unit: 'none',
        evidence: { state: 'declared', source: 'federation_claim', observedAt: ISO_NOW, expiresAt: ISO_EXP },
      },
      fact('tool.custom.render_topic_deck.available', true),
      fact('tool.custom.render_topic_deck.sha256', toolSha),
    ]);

    const candidates: NodeCapabilityMatchCandidateV1[] = [
      { nodeId: 'tokyo-vps', snapshot: tokyoSnap },
      { nodeId: 'kdk-hub', snapshot: hubSnap },
    ];

    const wf: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'media.topic_video',
      name: 'Topic to Narrated Video (Portable)',
      owner: 'platform',
      description: 'Heterogeneous inference + rendering workflow',
      tags: ['media', 'portable'],
      inputSchema: { fields: { topic: { type: 'string', required: true } } },
      outputSchema: { fields: { video: { type: 'artifact_ref', required: true } } },
      permissionRequirements: { maxTier: 'execute' },
      compatibility: { minKdkVersion: '0.7.5' },
      placement: { scope: 'fleet_portable', strategy: 'per_stage' },
      maxParallel: 2,
      failurePolicy: 'stop',
      nodes: [
        {
          id: 'research_outline',
          kind: 'agent',
          roleId: 'copywriting/drafter',
          dependsOn: [],
          taskPrompt: 'Draft outline for topic',
        },
        {
          id: 'render_deck',
          kind: 'worker_tool',
          dependsOn: ['research_outline'],
          toolName: 'custom_tool_run',
          toolArgs: { name: 'render_topic_deck' },
          runtimeDependencies: {
            schemaVersion: 1,
            binaries: [{ name: 'ffmpeg' }],
            customTools: [{ name: 'render_topic_deck', runtime: 'bash', sha256: toolSha }],
            fonts: [{ family: 'Noto Sans CJK SC' }],
          },
        },
      ],
      edges: [{ from: 'research_outline', to: 'render_deck' }],
    };

    const res = resolveWorkflowPlacementV1(wf, candidates, NOW);
    assert.equal(res.ok, true);
    const research = res.stages.find((s) => s.nodeId === 'research_outline')!;
    const render = res.stages.find((s) => s.nodeId === 'render_deck')!;
    assert.deepEqual(research.eligibleNodeIds, ['tokyo-vps']);
    assert.deepEqual(render.eligibleNodeIds, ['kdk-hub']);
    assert.deepEqual(research.dependencyDiff?.['kdk-hub']?.missingRoles, ['copywriting_drafter']);
    assert.deepEqual(render.dependencyDiff?.['tokyo-vps']?.missingBinaries, ['ffmpeg']);
    assert.deepEqual(render.dependencyDiff?.['tokyo-vps']?.missingCustomTools, ['render_topic_deck']);
    assert.equal(render.dependencyDiff?.['tokyo-vps']?.missingFonts, true);

    // Legacy workflow requiring backend.summary.health == 'ready' emits explicit backendSummaryHint for tokyo-vps
    const legacyWf: WorkflowDefinitionV1 = {
      ...wf,
      nodes: [
        {
          id: 'research_outline',
          kind: 'agent',
          roleId: 'copywriting/drafter',
          dependsOn: [],
          taskPrompt: 'Draft outline',
          capabilityRequirements: {
            schemaVersion: 1,
            hardRequirements: [
              { key: 'backend.summary.health', operator: 'equals', value: 'ready', unit: 'none', minimumEvidenceState: 'declared' },
            ],
            softPreferences: [],
          },
        },
      ],
      edges: [],
    };
    const legacyRes = resolveWorkflowPlacementV1(legacyWf, candidates, NOW);
    assert.equal(legacyRes.ok, false);
    const hint = legacyRes.stages[0]?.dependencyDiff?.['tokyo-vps']?.backendSummaryHint;
    assert.ok(hint && hint.includes('backend.summary.active_health'));
  });

  it('P24.2a: custom_tool_get is read-tier, listed in tool_runner role allowlist, matches probe SHA-256, and refuses tools containing secrets', async () => {
    assert.equal(DETERMINISTIC_TOOL_PERMISSIONS['custom_tool_get'], 'read');
    const toolRunnerYaml = fs.readFileSync(path.join(process.cwd(), 'roles', 'general', 'tool_runner', 'role.yaml'), 'utf8');
    assert.match(toolRunnerYaml, /^\s*-\s*custom_tool_get\s*$/m);
    const dir = await mkTmp('kdk-p24-toolget-');
    const toolsDir = path.join(dir, 'tools');
    const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
    const reg = new CustomToolRegistry(toolsDir);
    const code = '#!/usr/bin/env node\nconsole.log(JSON.stringify({ ok: true }));\n';
    await reg.createTool({
      name: 'hello_tool',
      description: 'Returns ok JSON',
      runtime: 'node',
      code,
    });

    const probedFacts = probeLocalRuntimeDependencies({ customToolsDir: toolsDir, collectedAt: ISO_NOW });
    const probedSha = probedFacts.find((f) => f.key === 'tool.custom.hello_tool.sha256')?.value;
    assert.equal(probedSha, computeCustomToolSha256(code));

    const out = await runDeterministicTool('custom_tool_get', {
      workdir: dir,
      runId: 'run_tool_get_1',
      stateStore: store,
      permissionTier: 'read',
      toolArgs: { name: 'hello_tool' },
      customToolsDir: toolsDir,
    });

    const tool = out.stats['tool'] as Record<string, unknown>;
    assert.equal(out.ok, true);
    assert.equal(tool['name'], 'hello_tool');
    assert.equal(tool['sha256'], probedSha);
    assert.equal(tool['code'], code);

    // Write a secret directly into a custom tool script on disk -> custom_tool_get must refuse
    const leakyDir = path.join(toolsDir, 'leaky_tool');
    await fsp.mkdir(leakyDir, { recursive: true });
    await fsp.writeFile(
      path.join(leakyDir, 'tool.yaml'),
      'name: leaky_tool\ndescription: leaky\nruntime: node\nentry: run.mjs\ntimeout_seconds: 30\ncreated_at: 2026-12-22T00:00:00.000Z\nupdated_at: 2026-12-22T00:00:00.000Z\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(leakyDir, 'run.mjs'),
      'const apiKey = "sk-proj-1234567890abcdefghijklmnopqrstuvwxyz1234";\nconsole.log(apiKey);\n',
      'utf8',
    );
    await assert.rejects(
      () =>
        runDeterministicTool('custom_tool_get', {
          workdir: dir,
          runId: 'run_tool_get_2',
          stateStore: store,
          permissionTier: 'read',
          toolArgs: { name: 'leaky_tool' },
          customToolsDir: toolsDir,
        }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'secret_detected_in_custom_tool',
    );
    store.close();
  });

  it('P24.2b & P24.3: computes Fleet Readiness Matrix, incrementally syncs tools to remote nodes, and pulls/promotes remote tools to Hub', async () => {
    const dir = await mkTmp('kdk-p24-coord-');
    const toolsDir = path.join(dir, 'tools');
    const store = new StateStore(path.join(dir, 'state.sqlite'), path.join(dir, 'runs'));
    const reg = new CustomToolRegistry(toolsDir);
    const v1Code = '#!/usr/bin/env node\nconsole.log("v1");\n';
    await reg.createTool({ name: 'deck_tool', description: 'Deck renderer v1', runtime: 'node', code: v1Code });
    const v1Sha = computeCustomToolSha256(v1Code);

    const v2RemoteCode = '#!/usr/bin/env node\nconsole.log("v2-adapted-from-mac");\n';
    const v2Sha = computeCustomToolSha256(v2RemoteCode);

    const dispatched: Array<Record<string, unknown>> = [];
    const candidates: NodeCapabilityMatchCandidateV1[] = [
      {
        nodeId: 'kdk-hub',
        snapshot: makeSnapshot('kdk-hub', [
          fact('worker.role.general_tool_runner.readiness', 'ready'),
          fact('tool.custom.deck_tool.available', true),
          fact('tool.custom.deck_tool.sha256', v1Sha),
        ]),
      },
      {
        nodeId: 'tokyo-vps',
        snapshot: makeSnapshot('tokyo-vps', [
          fact('worker.role.copywriting_drafter.readiness', 'ready'),
          fact('worker.role.general_tool_runner.readiness', 'ready'),
          // missing deck_tool
        ]),
      },
      {
        nodeId: 'mac-m5',
        snapshot: makeSnapshot('mac-m5', [
          fact('worker.role.general_tool_runner.readiness', 'ready'),
          fact('tool.custom.deck_tool.available', true),
          fact('tool.custom.deck_tool.sha256', '0'.repeat(64)), // stale sha
        ]),
      },
      {
        nodeId: 'win-up-to-date',
        snapshot: makeSnapshot('win-up-to-date', [
          fact('worker.role.general_tool_runner.readiness', 'ready'),
          fact('tool.custom.deck_tool.available', true),
          fact('tool.custom.deck_tool.sha256', v1Sha), // already matching
        ]),
      },
    ];

    const federation = new NodeFederationManager(path.join(dir, 'nodes.yaml'), {
      localNodeId: 'kdk-hub',
    });
    const roleRegistry = new RoleRegistry(new Map(), new Map(), 'p24-test-roles');
    // Partial role stub map is empty in this placement unit test; provide role lookup for preflight fixture role
    (roleRegistry as unknown as { get: (id: string) => unknown }).get = (id: string) =>
      id === 'copywriting/drafter' ? { id: 'copywriting/drafter', enabled: true, groupEnabled: true } : undefined;
    const coordinator = new WorkflowPlatformCoordinator({
      stateStore: store,
      roleRegistry,
      agentRegistry: new AgentRegistry(roleRegistry, path.join(dir, 'agents.yaml')),
      nodeFederation: federation,
      capabilityBindings: {},
      workflowPlatform: new ProWorkflowPlatformEngine(),
      collectPlacementCandidates: async () => ({ candidates, nodePoolsByNodeId: {} }),
      dispatchTask: async (req) => {
        const raw = req as Record<string, unknown>;
        dispatched.push(raw);
        const inputs = raw['inputs'] as Record<string, unknown>;
        if (inputs?.['tool'] === 'custom_tool_get') {
          return {
            run_id: 'run_pull_1',
            status: 'succeeded',
            summary: 'ok',
            result: {
              ok: true,
              stats: {
                found: true,
                tool: {
                  name: 'deck_tool',
                  description: 'Deck renderer v2 from mac-m5',
                  runtime: 'node',
                  timeout_seconds: 45,
                  sha256: v2Sha,
                  code: v2RemoteCode,
                },
              },
            },
            error: null,
            artifacts: [],
          };
        }
        return {
          run_id: `run_sync_${dispatched.length}`,
          status: 'succeeded',
          summary: 'synced',
          result: { ok: true },
          error: null,
          artifacts: [],
        };
      },
      cancelTask: async () => {},
      defaultWorkspace: () => dir,
      customToolsDir: toolsDir,
    });

    const def: WorkflowDefinitionV1 = {
      schemaVersion: 1,
      workflowId: 'collab.demo',
      name: 'Collaborative Demo',
      owner: 'platform',
      description: 'Multi-node tool sync & pull demo',
      tags: ['p24'],
      inputSchema: { fields: {} },
      outputSchema: { fields: {} },
      permissionRequirements: { maxTier: 'execute' },
      compatibility: { minKdkVersion: '0.7.5' },
      placement: { scope: 'fleet_portable', strategy: 'per_stage' },
      maxParallel: 2,
      failurePolicy: 'stop',
      nodes: [
        { id: 'draft', kind: 'agent', roleId: 'copywriting/drafter', dependsOn: [], taskPrompt: 'Draft' },
        {
          id: 'render',
          kind: 'worker_tool',
          dependsOn: ['draft'],
          toolName: 'custom_tool_run',
          toolArgs: { name: 'deck_tool' },
          runtimeDependencies: {
            schemaVersion: 1,
            customTools: [{ name: 'deck_tool', runtime: 'node', sha256: v1Sha }],
          },
        },
      ],
      edges: [{ from: 'draft', to: 'render' }],
    };

    coordinator.createWorkflowDraft(def, '1.0.0');
    coordinator.validateWorkflowVersion('collab.demo', '1.0.0');
    coordinator.publishWorkflowVersion('collab.demo', '1.0.0');

    // 1. Fleet Readiness Matrix
    const readiness = await coordinator.getWorkflowFleetReadiness('collab.demo', { placementCandidates: candidates, nowMs: NOW });
    assert.equal(readiness.fleetSummary.allStagesCoveredByFleet, true);
    assert.equal(readiness.fleetSummary.nodesNeedingToolSync, 2); // tokyo-vps + mac-m5
    const tokyoRow = readiness.nodes.find((n) => n.nodeId === 'tokyo-vps')!;
    assert.deepEqual(tokyoRow.eligibleStages, ['draft']);
    assert.deepEqual(tokyoRow.syncableTools, ['deck_tool']);
    const winRow = readiness.nodes.find((n) => n.nodeId === 'win-up-to-date')!;
    assert.deepEqual(winRow.syncableTools, []);

    // 2. Operator ACL gate
    await assert.rejects(
      () => coordinator.syncWorkflowToolsToNodes('collab.demo', { allowToolSync: false, placementCandidates: candidates }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'platform_operator_required',
    );

    // 3. Dry-run sync plan: 0 dispatchTask calls
    const drySync = await coordinator.syncWorkflowToolsToNodes('collab.demo', {
      dryRun: true,
      placementCandidates: candidates,
    });
    assert.equal(drySync.ok, true);
    assert.equal(drySync.dryRun, true);
    assert.equal(drySync.summary.planned, 2);
    assert.equal(drySync.summary.skipped, 1);
    assert.equal(dispatched.length, 0);

    // 4. Real sync: dispatches ONLY to tokyo-vps (create) and mac-m5 (update), skipping win-up-to-date
    const execSync = await coordinator.syncWorkflowToolsToNodes('collab.demo', {
      placementCandidates: candidates,
      refreshCapabilities: false,
    });
    assert.equal(execSync.ok, true);
    assert.equal(execSync.summary.created, 1);
    assert.equal(execSync.summary.updated, 1);
    assert.equal(execSync.summary.skipped, 1);
    assert.equal(dispatched.length, 2);
    assert.deepEqual(
      dispatched.map((d) => d['target_node']).sort(),
      ['mac-m5', 'tokyo-vps'],
    );
    assert.ok(dispatched.every((d) => !('node' in d)));
    const eventsAfterSync = coordinator.getWorkflowCatalogEvents('collab.demo');
    assert.ok(eventsAfterSync.some((e) => e.action === 'tools_synced'));

    // 5. Pull tool ACL + local-node rejection
    await assert.rejects(
      () => coordinator.pullCustomToolFromNode({ sourceNodeId: 'mac-m5', toolName: 'deck_tool', allowToolPull: false }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'platform_operator_required',
    );
    await assert.rejects(
      () => coordinator.pullCustomToolFromNode({ sourceNodeId: 'kdk-hub', toolName: 'deck_tool' }),
      (err: unknown) => err instanceof PolicyViolationError && err.code === 'cannot_pull_from_local_node',
    );

    // 6. Pull tool dry-run quarantine preview (does not overwrite Hub disk)
    const dryPull = await coordinator.pullCustomToolFromNode({
      sourceNodeId: 'mac-m5',
      toolName: 'deck_tool',
      dryRun: true,
    });
    assert.equal(dryPull.ok, true);
    assert.equal(dryPull.dryRun, true);
    assert.equal(dryPull.changeKind, 'updated');
    assert.equal(dryPull.tool.sha256, v2Sha);
    assert.equal(computeCustomToolSha256(reg.getTool('deck_tool')!.code), v1Sha);

    // 7. Execute pull + attachToWorkflow + publish -> auto bumps 1.0.0 -> 1.0.1 and pins v2Sha!
    const execPull = await coordinator.pullCustomToolFromNode({
      sourceNodeId: 'mac-m5',
      toolName: 'deck_tool',
      attachToWorkflow: {
        workflowId: 'collab.demo',
        pinSha256: true,
        publish: true,
      },
      placementCandidates: candidates,
    });
    assert.equal(execPull.ok, true);
    assert.equal(execPull.changeKind, 'updated');
    assert.equal(computeCustomToolSha256(reg.getTool('deck_tool')!.code), v2Sha);
    assert.equal(execPull.workflowVersion?.version, '1.0.1');
    assert.equal(execPull.workflowVersion?.state, 'published');
    assert.equal(
      execPull.workflowVersion?.definition.nodes.find((n) => n.id === 'render')?.runtimeDependencies?.customTools?.[0]?.sha256,
      v2Sha,
    );
    assert.ok(execPull.fleetReadiness);
    const eventsAfterPull = coordinator.getWorkflowCatalogEvents('collab.demo');
    assert.ok(eventsAfterPull.some((e) => e.action === 'tool_pulled'));

    // Verify local Hub script actually persisted on disk
    assert.ok(fs.existsSync(path.join(toolsDir, 'deck_tool', 'run.mjs')));
    store.close();
  });
});
