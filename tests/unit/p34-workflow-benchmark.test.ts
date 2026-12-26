import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AgentRegistry } from '../../dispatcher/core/agent-registry.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { RoleRegistry } from '../../dispatcher/core/registry.js';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { WorkflowPlatformCoordinator } from '../../dispatcher/core/workflow-coordinator.js';
import {
  extractTemplateVariables,
  renderWorkflowPromptTemplate,
} from '../../dispatcher/core/workflow-template.js';
import { validateWorkflowDefinitionV1, type WorkflowDefinitionV1 } from '../../dispatcher/pro/workflow-definition.js';
import { ProWorkflowPlatformEngine } from '../../dispatcher/pro/workflow-platform-engine.js';
import { makeSyntheticCapabilityCandidate } from '../helpers/workflow-harness.js';

const PROJECT_ROOT = path.resolve(process.cwd());

describe('P34 Workflow Engine Hardening & Benchmark Reference Workflow (P16 realigned)', () => {
  it('safely renders {{inputs.x}}, {{$input.x}}, {{x}}, and {{nodes.<id>.<field>}} while blocking prototype traversal', () => {
    const template =
      'Topic={{inputs.topic}} | Style={{$input.visual_style}} | Count={{slide_count}} | Outline={{nodes.research.outline_md}} | Bad={{inputs.__proto__.polluted}} | Missing={{inputs.nope}}';
    assert.deepEqual(extractTemplateVariables(template), [
      'inputs.topic',
      '$input.visual_style',
      'slide_count',
      'nodes.research.outline_md',
      'inputs.__proto__.polluted',
      'inputs.nope',
    ]);
    const res = renderWorkflowPromptTemplate(template, {
      inputs: { topic: 'AI Agents', visual_style: 'apple-editorial-light', slide_count: 10 },
      nodes: { research: { outline_md: '# Slide 1' } },
    });
    assert.equal(
      res.rendered,
      'Topic=AI Agents | Style=apple-editorial-light | Count=10 | Outline=# Slide 1 | Bad={{inputs.__proto__.polluted}} | Missing={{inputs.nope}}',
    );
    assert.deepEqual(res.missingVariables, ['inputs.__proto__.polluted', 'inputs.nope']);
  });

  it('validates workflows/topic-to-narrated-video.v2.json with single-source dependsOn (no edges array, no hardcoded host)', () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'workflows', 'topic-to-narrated-video.v2.json'), 'utf8'),
    ) as {
      edges?: unknown;
      nodes: Array<{
        id: string;
        kind: string;
        allowedNodes?: string[];
        capabilityRequirements?: { hardRequirements?: Array<{ key: string }> };
      }>;
    };
    const result = validateWorkflowDefinitionV1(raw as WorkflowDefinitionV1);
    assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
    assert.equal(raw.edges, undefined);
    // Verify no hardcoded node locks or whole-host backend.summary.health requirements
    for (const node of raw.nodes) {
      assert.equal(node.allowedNodes, undefined, `Node ${node.id} must not hardcode allowedNodes`);
      const hardReqs = node.capabilityRequirements?.hardRequirements ?? [];
      assert.equal(
        hardReqs.some((r) => r.key === 'backend.summary.health'),
        false,
        `Node ${node.id} must not lock on whole-host backend.summary.health`,
      );
    }
    assert.ok(raw.nodes.some((n) => n.id === 'validate_deck_spec' && n.kind === 'quality_gate'));
  });

  it('rejects unknown prompt variables, unlinked node references, invalid maxTurns, and invalid mcpTools', () => {
    const base = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, 'workflows', 'topic-to-narrated-video.v2.json'), 'utf8'),
    );
    base.nodes[0].taskPrompt = 'Use {{inputs.does_not_exist}} and {{nodes.encode_topic_video.softsub_mp4}}';
    base.nodes[0].maxTurns = 999;
    base.nodes[0].mcpTools = [{ server: '', allow: ['ok'] }];
    const result = validateWorkflowDefinitionV1(base);
    assert.equal(result.ok, false);
    const codes = new Set(result.issues.map((i) => i.code));
    assert.ok(codes.has('unknown_prompt_variable'), `missing unknown_prompt_variable in ${[...codes]}`);
    assert.ok(codes.has('unlinked_prompt_variable'), `missing unlinked_prompt_variable in ${[...codes]}`);
    assert.ok(codes.has('invalid_max_turns'), `missing invalid_max_turns in ${[...codes]}`);
    assert.ok(codes.has('invalid_mcp_tools'), `missing invalid_mcp_tools in ${[...codes]}`);
  });

  it('interpolates {{inputs.*}} prompts, polls running tasks asynchronously past the 25s clamp, and records output contract mismatches', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p34-wf-'));
    try {
      const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
      const roles = RoleRegistry.load(
        PROJECT_ROOT,
        path.join(PROJECT_ROOT, 'roles', 'registry.yaml'),
        { userRolesDir: path.join(tmp, 'roles') },
      );
      const agents = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'));
      const federation = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-local' });

      const seenPrompts: string[] = [];
      let polls = 0;
      const coordinator = new WorkflowPlatformCoordinator({
        stateStore: store,
        roleRegistry: roles,
        agentRegistry: agents,
        nodeFederation: federation,
        capabilityBindings: {},
        workflowPlatform: new ProWorkflowPlatformEngine(),
        taskPollIntervalMs: 25,
        collectPlacementCandidates: async () => ({
          candidates: [],
          nodePoolsByNodeId: {},
        }),
        dispatchTask: async (rawReq) => {
          seenPrompts.push(String((rawReq as Record<string, unknown>)['task'] ?? ''));
          return {
            run_id: 'run_async_1',
            status: 'running',
            summary: null,
            result: null,
            error: null,
            artifacts: [],
          };
        },
        getTaskAsync: async (runId) => {
          polls += 1;
          if (polls === 1) {
            return { run_id: runId, status: 'running', summary: null, result: null, error: null, artifacts: [] };
          }
          if (polls === 2) {
            return { run_id: runId, status: 'validating', summary: null, result: null, error: null, artifacts: [] };
          }
          return {
            run_id: runId,
            status: 'succeeded',
            summary: 'done asynchronously',
            result: { summary: 'only summary returned' },
            error: null,
            artifacts: [],
          };
        },
        cancelTask: async () => null,
        defaultWorkspace: () => tmp,
      });

      const def = {
        schemaVersion: 1 as const,
        workflowId: 'p34-async-template',
        name: 'Async Template Smoke',
        owner: 'test',
        description: 'Tests prompt rendering and async polling.',
        tags: ['test'],
        inputSchema: {
          fields: {
            topic: { type: 'string' as const, required: true },
          },
        },
        outputSchema: { fields: {} },
        permissionRequirements: {
          maxTier: 'read' as const,
          requiredDataPolicies: ['local_only' as const],
          allowedTrustZones: ['private_lan' as const],
        },
        compatibility: { minKdkVersion: '0.9.0' },
        placement: { strategy: 'single_node' as const, scope: 'fleet_portable' as const, roleReadinessPolicy: 'off' as const },
        maxParallel: 1,
        failurePolicy: 'stop' as const,
        nodes: [
          {
            id: 'step_one',
            kind: 'agent' as const,
            roleId: 'coding/scout',
            dependsOn: [],
            timeoutSeconds: 10,
            maxTurns: 4,
            inputMappings: { topic: '$input.topic' },
            outputFields: ['outline_md'],
            taskPrompt: 'Draft outline for {{inputs.topic}}',
          },
        ],
      };

      const registered = coordinator.createWorkflowDraft(def, '1.0.0');
      assert.equal(registered.workflowId, 'p34-async-template');
      coordinator.validateWorkflowVersion('p34-async-template', '1.0.0');
      coordinator.publishWorkflowVersion('p34-async-template', '1.0.0');

      const started = await coordinator.startWorkflowRun('p34-async-template', {
        version: '1.0.0',
        inputs: { topic: 'KestrelDock P34' },
        placementCandidates: [
          makeSyntheticCapabilityCandidate({
            nodeId: 'hub-local',
            roles: ['coding/scout'],
          }),
        ],
      });

      const done = await coordinator.waitForWorkflowRun(started.runId, 10);
      assert.equal(done?.status, 'succeeded', JSON.stringify(done));
      assert.equal(polls, 3, 'Should poll through running and validating until terminal succeeded state');
      assert.equal(seenPrompts[0], 'Draft outline for KestrelDock P34', 'Should interpolate {{inputs.topic}} without redundant Mapped inputs suffix');
      assert.equal(done?.snapshot.stageBindings[0]?.parameters?.['maxTurns'], 4);
      const events = store.getWorkflowRunEvents(started.runId);
      assert.ok(
        events.some((e) => e.eventType === 'workflow_stage_output_contract_mismatch'),
        'Should record workflow_stage_output_contract_mismatch when declared outputFields are absent',
      );
      store.close();
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('nests custom_tool_run mappedInputs under tool_args.args, merges JSON stdout_preview, and clears omitted optional template vars', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p34-toolargs-'));
    try {
      const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
      const roles = RoleRegistry.load(
        PROJECT_ROOT,
        path.join(PROJECT_ROOT, 'roles', 'registry.yaml'),
        { userRolesDir: path.join(tmp, 'roles') },
      );
      const agents = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'));
      const federation = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-local' });
      const seenPrompts: string[] = [];
      let seenToolArgs: Record<string, unknown> | undefined;

      const coordinator = new WorkflowPlatformCoordinator({
        stateStore: store,
        roleRegistry: roles,
        agentRegistry: agents,
        nodeFederation: federation,
        capabilityBindings: {},
        workflowPlatform: new ProWorkflowPlatformEngine(),
        collectPlacementCandidates: async () => ({ candidates: [], nodePoolsByNodeId: {} }),
        dispatchTask: async (rawReq) => {
          const req = rawReq as { role?: string; task?: string; inputs?: { tool?: string; tool_args?: Record<string, unknown> } };
          if (req.inputs?.tool === 'custom_tool_run') {
            seenToolArgs = req.inputs.tool_args;
            return {
              run_id: 'task_tool_1',
              status: 'succeeded',
              summary: 'done',
              result: {
                tool: 'custom_tool_run',
                ok: true,
                summary: 'wrapper',
                stats: {
                  stdout_preview: JSON.stringify({
                    ok: true,
                    checks: { research_present: true },
                    issues: [],
                    verificationResult: { accepted: true, decisionHash: 'f'.repeat(64) },
                    summary: 'Deck spec validation passed (1/1 checks).',
                  }),
                },
                artifacts: [],
              },
              error: null,
              artifacts: [],
            };
          }
          seenPrompts.push(String(req.task ?? ''));
          return {
            run_id: 'task_agent_1',
            status: 'succeeded',
            summary: 'drafted',
            result: { summary: 'drafted', sections: [{ title: 'S1', content: 'ok' }] },
            error: null,
            artifacts: [],
          };
        },
        cancelTask: async () => {},
        defaultWorkspace: () => tmp,
      });

      const def = {
        schemaVersion: 1 as const,
        workflowId: 'p34-tool-args-wrap',
        name: 'P34 Tool Args Wrap',
        owner: 'test',
        description: 'Ensures custom_tool_run receives nested args and omitted optional inputs clear cleanly',
        tags: ['test'],
        inputSchema: {
          fields: {
            topic: { type: 'string' as const, required: true },
            source_brief: { type: 'string' as const, required: false },
          },
        },
        outputSchema: { fields: {} },
        permissionRequirements: {
          maxTier: 'execute' as const,
          requiredDataPolicies: ['local_only' as const],
          allowedTrustZones: ['private_lan' as const],
        },
        compatibility: { minKdkVersion: '0.9.0' },
        placement: { strategy: 'per_stage' as const, scope: 'fleet_portable' as const, roleReadinessPolicy: 'off' as const },
        maxParallel: 1,
        failurePolicy: 'stop' as const,
        nodes: [
          {
            id: 'draft',
            kind: 'agent' as const,
            roleId: 'coding/scout',
            dependsOn: [],
            inputMappings: { topic: '$input.topic', source_brief: '$input.source_brief' },
            outputFields: ['summary', 'sections'],
            taskPrompt: 'Topic: {{inputs.topic}}\nBrief:{{inputs.source_brief}}',
          },
          {
            id: 'check',
            kind: 'worker_tool' as const,
            dependsOn: ['draft'],
            requiredPermissionTier: 'execute' as const,
            toolName: 'custom_tool_run',
            toolArgs: { name: 'validate_deck_spec' },
            inputMappings: {
              research_summary: '$node.draft.summary',
              research_sections: '$node.draft.sections',
            },
            outputFields: ['ok', 'checks', 'issues', 'verificationResult'],
          },
        ],
      };

      coordinator.createWorkflowDraft(def, '1.0.0');
      coordinator.validateWorkflowVersion('p34-tool-args-wrap', '1.0.0');
      coordinator.publishWorkflowVersion('p34-tool-args-wrap', '1.0.0');

      const candidate = makeSyntheticCapabilityCandidate({
        nodeId: 'hub-local',
        roles: ['coding/scout'],
      });
      const snap = candidate.snapshot as { capabilities: Array<Record<string, unknown>>; collectedAt: string; expiresAt: string };
      snap.capabilities.push({
        key: 'tool.custom.validate_deck_spec.available',
        temporalClass: 'dynamic',
        unit: 'none',
        value: true,
        evidence: { state: 'verified', source: 'verification_probe', observedAt: snap.collectedAt, expiresAt: snap.expiresAt },
      });

      const started = await coordinator.startWorkflowRun('p34-tool-args-wrap', {
        version: '1.0.0',
        inputs: { topic: 'WrapTest' },
        placementCandidates: [candidate],
      });

      const done = await coordinator.waitForWorkflowRun(started.runId, 10);
      assert.equal(done?.status, 'succeeded', JSON.stringify(done));
      assert.equal(seenPrompts[0], 'Topic: WrapTest\nBrief:', 'Omitted optional input should render empty without leaking {{...}}');
      assert.deepEqual(seenToolArgs, {
        name: 'validate_deck_spec',
        args: {
          research_summary: 'drafted',
          research_sections: [{ title: 'S1', content: 'ok' }],
        },
      });
      assert.equal(done?.stages['check']?.output?.['summary'], 'Deck spec validation passed (1/1 checks).');
      assert.deepEqual(done?.stages['check']?.output?.['checks'], { research_present: true });
      assert.equal(
        (done?.stages['check']?.output?.['verificationResult'] as { accepted?: boolean } | undefined)?.accepted,
        true,
      );
      store.close();
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('fails non-validator custom_tool_run stages when ok === false instead of silently succeeding', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-p34-toolfail-'));
    try {
      const store = new StateStore(path.join(tmp, 'state.sqlite'), path.join(tmp, 'runs'));
      const roles = RoleRegistry.load(
        PROJECT_ROOT,
        path.join(PROJECT_ROOT, 'roles', 'registry.yaml'),
        { userRolesDir: path.join(tmp, 'roles') },
      );
      const agents = new AgentRegistry(roles, path.join(tmp, 'agents.yaml'));
      const federation = new NodeFederationManager(path.join(tmp, 'nodes.yaml'), { localNodeId: 'hub-local' });

      const coordinator = new WorkflowPlatformCoordinator({
        stateStore: store,
        roleRegistry: roles,
        agentRegistry: agents,
        nodeFederation: federation,
        capabilityBindings: {},
        workflowPlatform: new ProWorkflowPlatformEngine(),
        collectPlacementCandidates: async () => ({ candidates: [], nodePoolsByNodeId: {} }),
        dispatchTask: async () => ({
          run_id: 'task_burn_fail',
          status: 'succeeded',
          summary: "Custom tool 'burn_topic_hardsub' exited with code 1.",
          result: {
            tool: 'custom_tool_run',
            ok: false,
            summary: "Custom tool 'burn_topic_hardsub' exited with code 1.",
            stats: {
              timed_out: false,
              exit_code: 1,
              stdout_preview: JSON.stringify({ ok: false, error: 'source video not found' }),
            },
            artifacts: [],
          },
          error: null,
          artifacts: [],
        }),
        cancelTask: async () => null,
        defaultWorkspace: () => tmp,
      });

      const def = {
        schemaVersion: 1 as const,
        workflowId: 'p34-action-tool-fail',
        name: 'P34 Action Tool Fail',
        owner: 'test',
        description: 'Ensures non-validator custom_tool_run ok=false fails the stage',
        tags: ['test'],
        inputSchema: { fields: {} },
        outputSchema: { fields: {} },
        permissionRequirements: {
          maxTier: 'execute' as const,
          requiredDataPolicies: ['local_only' as const],
          allowedTrustZones: ['private_lan' as const],
        },
        compatibility: { minKdkVersion: '0.9.0' },
        placement: { strategy: 'per_stage' as const, scope: 'fleet_portable' as const, roleReadinessPolicy: 'off' as const },
        maxParallel: 1,
        failurePolicy: 'stop' as const,
        nodes: [
          {
            id: 'burn',
            kind: 'worker_tool' as const,
            dependsOn: [],
            requiredPermissionTier: 'execute' as const,
            toolName: 'custom_tool_run',
            toolArgs: { name: 'burn_topic_hardsub' },
          },
        ],
      };

      coordinator.createWorkflowDraft(def, '1.0.0');
      coordinator.validateWorkflowVersion('p34-action-tool-fail', '1.0.0');
      coordinator.publishWorkflowVersion('p34-action-tool-fail', '1.0.0');

      const candidate = makeSyntheticCapabilityCandidate({ nodeId: 'hub-local', roles: [] });
      const snap = candidate.snapshot as { capabilities: Array<Record<string, unknown>>; collectedAt: string; expiresAt: string };
      snap.capabilities.push({
        key: 'tool.custom.burn_topic_hardsub.available',
        temporalClass: 'dynamic',
        unit: 'none',
        value: true,
        evidence: { state: 'verified', source: 'verification_probe', observedAt: snap.collectedAt, expiresAt: snap.expiresAt },
      });

      const started = await coordinator.startWorkflowRun('p34-action-tool-fail', {
        version: '1.0.0',
        inputs: {},
        placementCandidates: [candidate],
        maxStageAttempts: 1,
      });
      const done = await coordinator.waitForWorkflowRun(started.runId, 10);
      assert.equal(done?.status, 'failed');
      assert.equal(done?.stages['burn']?.status, 'failed');
      assert.equal(done?.stages['burn']?.errorCode, 'custom_tool_failed');
      assert.equal(done?.stages['burn']?.errorMessage, 'source video not found');
      store.close();
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
