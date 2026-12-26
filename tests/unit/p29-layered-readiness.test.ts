import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ModelProber, validateInferenceProbeResponse } from '../../dispatcher/backends/model-prober.js';
import { ResilientBackendRouter } from '../../dispatcher/backends/resilient-router.js';
import { buildFleetHealthVerification } from '../../dispatcher/core/fleet-ops.js';
import { getDefaultEditionProfile } from '../../dispatcher/core/edition-profile.js';
import { NodeFederationManager } from '../../dispatcher/core/node-federation.js';
import { ToolReadinessProber } from '../../dispatcher/core/tool-readiness-prober.js';
import { canonicalizeSandboxPaths } from '../../dispatcher/platforms/sandbox-paths.js';
import type {
  BackendConfig,
  CapabilityBinding,
  ChatCompletionRequest,
  ChatCompletionResponse,
  InferenceBackend,
  ModelHealthSnapshot,
  RoleDefinition,
  SandboxProvider,
} from '../../dispatcher/core/types.js';
import { evaluateRoleWorkerCandidate } from '../../dispatcher/core/worker-candidates.js';
import { buildNodeWorkerHealthProfile } from '../../dispatcher/core/worker-health.js';
import { renderNodeControlPlaneClientScript } from '../../dispatcher/web/ui/views/node-ops.js';

function makeFakeBackend(
  name: string,
  responder: (req: ChatCompletionRequest) => Promise<ChatCompletionResponse>,
): InferenceBackend {
  return {
    name,
    driver: 'openai_compat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKey: 'test-key',
    isLocal: true,
    capabilities: {
      continuous_batching: false,
      prefix_cache: 'none',
      dynamic_lora: false,
      native_grammar: false,
    },
    healthCheck: async () => ({
      ok: true,
      backend: name,
      driver: 'openai_compat',
      baseUrl: 'http://127.0.0.1:11434/v1',
      latencyMs: 5,
      models: ['test-model'],
    }),
    chatCompletion: responder,
  };
}

function makeTestRole(overrides: Partial<RoleDefinition> = {}): RoleDefinition {
  return {
    id: 'coding/scout',
    name: 'scout',
    group: 'coding',
    description: 'test role',
    source: 'builtin',
    enabled: true,
    groupEnabled: true,
    adapter: 'generic_agent',
    capability: 'code_reasoning',
    permission_tier: 'read',
    write_access: 'none',
    data_policy: 'local_only',
    pre_pipeline: [],
    post_pipeline: [],
    soul: 'soul.md',
    soulContent: 'test soul',
    skill_mode: 'explicit_only',
    skills: [],
    skillContents: [],
    tools: ['list_dir'],
    mcp_tools: [],
    sandbox_profile: 'readonly_local_only',
    allow_nested_subagents: false,
    idempotent: true,
    max_retries: 0,
    max_turns: 4,
    timeout_seconds: 60,
    result_schema: 'scout',
    configHash: 'test-hash',
    ...overrides,
  };
}

describe('P29 Three-Tier Layered Node Readiness (Node Ready / Tool Ready / Worker Ready)', () => {
  it('P29.2: ToolReadinessProber verifies real sandbox nonce execution, caches within TTL, and fails closed on broken sandbox or unreadable workspace', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p29-tool-'));
    try {
      const wsDir = path.join(tmp, 'ws');
      fs.mkdirSync(wsDir, { recursive: true });

      let cleanedUp = 0;
      const workingSandbox: SandboxProvider = {
        name: 'test_sandbox',
        isAvailable: async () => true,
        wrapCommand: async (command, args) => ({
          command,
          args,
          env: { ...process.env } as Record<string, string>,
          sandboxed: true,
          sandboxType: 'test_sandbox',
          cleanup: async () => {
            cleanedUp += 1;
          },
        }),
      };

      let nowMs = 1_700_000_000_000;
      const prober = new ToolReadinessProber({
        sandbox: workingSandbox,
        getAllowedWorkspaces: () => [wsDir],
        tempBaseDir: tmp,
        ttlMs: 60_000,
        now: () => nowMs,
      });

      const snap1 = await prober.probe();
      assert.equal(snap1.ok, true);
      assert.equal(snap1.state, 'verified');
      assert.equal(snap1.reason_code, 'tool_self_test_verified');
      assert.equal(snap1.source, 'active_probe');
      assert.equal(snap1.sandbox_provider, 'test_sandbox');
      assert.equal(cleanedUp, 1);

      // Subsequent call within TTL uses cache without re-running sandbox
      nowMs += 10_000;
      const snap2 = await prober.probe();
      assert.equal(snap2.verified_at, snap1.verified_at);
      assert.equal(cleanedUp, 1);

      // Passive environmental failure circuit breaker trips after threshold
      prober.recordToolExecutionFailure('tool_env_failure');
      assert.equal(prober.getCachedSnapshot()?.state, 'degraded');
      prober.recordToolExecutionFailure('tool_env_failure');
      assert.equal(prober.getCachedSnapshot()?.state, 'unavailable');
      assert.equal(prober.getCachedSnapshot()?.ok, false);

      // Passive success clears failure circuit and restores verified state
      prober.recordToolExecutionSuccess(12);
      assert.equal(prober.getCachedSnapshot()?.state, 'verified');
      assert.equal(prober.getCachedSnapshot()?.source, 'passive_traffic');

      // Broken sandbox fails closed immediately
      const brokenSandbox: SandboxProvider = {
        name: 'broken_bwrap',
        isAvailable: async () => false,
        wrapCommand: async () => {
          throw new Error('should not run');
        },
      };
      const brokenProber = new ToolReadinessProber({
        sandbox: brokenSandbox,
        getAllowedWorkspaces: () => [wsDir],
        tempBaseDir: tmp,
      });
      const brokenSnap = await brokenProber.probe();
      assert.equal(brokenSnap.ok, false);
      assert.equal(brokenSnap.state, 'unavailable');
      assert.equal(brokenSnap.reason_code, 'tool_sandbox_unavailable');

      // Unreadable/missing workspace fails closed
      const missingWsProber = new ToolReadinessProber({
        sandbox: workingSandbox,
        getAllowedWorkspaces: () => [path.join(tmp, 'does-not-exist')],
        tempBaseDir: tmp,
      });
      const missingWsSnap = await missingWsProber.probe();
      assert.equal(missingWsSnap.ok, false);
      assert.equal(missingWsSnap.state, 'unavailable');
      assert.equal(missingWsSnap.reason_code, 'workspace_unreadable');

      // Strict sandbox requiring disjoint workdir/runDir works when allowedWorkspaces is empty or contains tempBaseDir
      const strictSandbox: SandboxProvider = {
        name: 'strict_disjoint_sandbox',
        isAvailable: async () => true,
        wrapCommand: async (command, args, opts) => {
          canonicalizeSandboxPaths(opts.workdir, opts.runDir);
          return {
            command,
            args,
            env: { ...process.env } as Record<string, string>,
            sandboxed: true,
            sandboxType: 'strict_disjoint_sandbox',
          };
        },
      };
      const emptyWsProber = new ToolReadinessProber({
        sandbox: strictSandbox,
        getAllowedWorkspaces: () => [],
        tempBaseDir: tmp,
      });
      const emptyWsSnap = await emptyWsProber.probe();
      assert.equal(emptyWsSnap.ok, true);
      assert.equal(emptyWsSnap.state, 'verified');
      assert.equal(emptyWsSnap.sandbox_provider, 'strict_disjoint_sandbox');

      const overlappingWsProber = new ToolReadinessProber({
        sandbox: strictSandbox,
        getAllowedWorkspaces: () => [tmp],
        tempBaseDir: tmp,
      });
      const overlappingWsSnap = await overlappingWsProber.probe();
      assert.equal(overlappingWsSnap.ok, true);
      assert.equal(overlappingWsSnap.state, 'verified');

      // wrapCommand throw fails closed instead of rejecting to unknown/tool_self_test_not_run
      const throwingWrapProber = new ToolReadinessProber({
        sandbox: {
          name: 'throwing_sandbox',
          isAvailable: async () => true,
          wrapCommand: async () => {
            throw new Error('unexpected wrap failure');
          },
        },
        getAllowedWorkspaces: () => [wsDir],
        tempBaseDir: tmp,
      });
      const throwingSnap = await throwingWrapProber.probe();
      assert.equal(throwingSnap.ok, false);
      assert.equal(throwingSnap.state, 'unavailable');
      assert.equal(throwingSnap.reason_code, 'tool_sandbox_exec_failed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P29.3: validateInferenceProbeResponse & ModelProber reject empty, think-only, HTML, and wrong-nonce replies while verifying real output', async () => {
    // Direct validator unit checks
    assert.equal(validateInferenceProbeResponse({ content: '' }, 'kdk_1a2b').reason_code, 'empty_inference_output');
    assert.equal(validateInferenceProbeResponse({ content: '   \n  ' }, 'kdk_1a2b').reason_code, 'empty_inference_output');
    assert.equal(
      validateInferenceProbeResponse({ content: '<think>still thinking...' }, 'kdk_1a2b').reason_code,
      'thinking_only_truncated_output',
    );
    assert.equal(
      validateInferenceProbeResponse({ content: '', reasoningContent: 'reasoning only' }, 'kdk_1a2b').reason_code,
      'thinking_only_truncated_output',
    );
    assert.equal(
      validateInferenceProbeResponse({ content: '<!doctype html><html>502 Bad Gateway</html>' }, 'kdk_1a2b').reason_code,
      'html_error_response',
    );
    assert.equal(
      validateInferenceProbeResponse({ content: 'OK kdk_ffff' }, 'kdk_1a2b').reason_code,
      'probe_nonce_mismatch',
    );
    assert.equal(
      validateInferenceProbeResponse({ content: 'Random unrelated text' }, 'kdk_1a2b').reason_code,
      'probe_verification_mismatch',
    );
    assert.equal(
      validateInferenceProbeResponse({ content: 'OK' }, 'kdk_1a2b', { requireNonce: true }).ok,
      false,
    );
    assert.equal(
      validateInferenceProbeResponse({ content: 'OK kdk_1a2b' }, 'kdk_1a2b', { requireNonce: true }).ok,
      true,
    );

    // Full ModelProber + ResilientBackendRouter integration check
    let mode: 'empty' | 'good' = 'empty';
    let probeCalls = 0;
    const backend = makeFakeBackend('local_primary', async (req) => {
      probeCalls += 1;
      const lastMsg = String(req.messages[req.messages.length - 1]?.content ?? '');
      const nonceMatch = lastMsg.match(/kdk_[0-9a-f]{4}/);
      return {
        content: mode === 'empty' ? '<think>cut off</think>' : `OK ${nonceMatch?.[0] ?? ''}`,
        finishReason: 'stop',
        model: 'test-model',
        usage: { promptTokens: 5, completionTokens: 4, cachedTokens: 0, reasoningTokens: 0, totalTokens: 9 },
      };
    });

    const backendConfigs: Record<string, BackendConfig> = {
      local_primary: {
        driver: 'openai_compat',
        base_url: 'http://127.0.0.1:11434/v1',
        api_key: 'test-key',
        health_check: '/models',
        is_local: true,
        capabilities: {
          continuous_batching: false,
          prefix_cache: 'none',
          dynamic_lora: false,
          native_grammar: false,
        },
        models: [{ id: 'test-model', enabled: true, priority: 1 }],
        probe: { enabled: true, interval_seconds: 300, skip_if_recently_used_sec: 300, timeout_ms: 5000, check_tool_calling: false },
      },
    };
    const bindings: Record<string, CapabilityBinding> = {
      code_reasoning: {
        capability: 'code_reasoning',
        backend: 'local_primary',
        model_id: 'test-model',
        adapter: null,
        reasoning_mode: 'off',
        max_context_tokens: 32768,
        max_output_tokens: 1024,
      },
    };

    const router = new ResilientBackendRouter();
    router.syncConfiguration({
      backends: new Map([['local_primary', backend]]),
      backendConfigs,
      capabilityBindings: bindings,
    });
    const prober = new ModelProber(router);

    // 1. Think-only truncated reply MUST fail verification and mark verification_state='failed'
    const failedSnap = await prober.probeModel('local_primary', 'test-model', { force: true, requireNonce: true });
    assert.notEqual(failedSnap.status, 'healthy');
    assert.equal(failedSnap.verification_state, 'failed');
    assert.match(failedSnap.error ?? '', /thinking_only_truncated_output/);

    // 2. Valid nonce reply promotes model to healthy + verified (active_probe)
    mode = 'good';
    const okSnap = await prober.probeModel('local_primary', 'test-model', { force: true, requireNonce: true });
    assert.equal(okSnap.status, 'healthy');
    assert.equal(okSnap.verification_state, 'verified');
    assert.equal(okSnap.verification_source, 'active_probe');
    assert.ok(okSnap.verified_at);

    // 3. Passive real traffic refreshes verification_source='passive_traffic' and skips redundant active probe
    const callsBefore = probeCalls;
    router.recordSuccess('local_primary', 'primary', 'test-model', 45, { verified: true });
    const passiveSnap = router.getModelHealthSnapshots('local_primary')[0]!;
    assert.equal(passiveSnap.verification_source, 'passive_traffic');
    assert.equal(passiveSnap.verification_state, 'verified');

    await prober.probeModel('local_primary', 'test-model', { force: false });
    assert.equal(probeCalls, callsBefore, 'Passive verified traffic must skip active probe within TTL');
  });

  it('P29.1 & P29.4: buildNodeWorkerHealthProfile computes 3-tier readiness_layers, blocks broken tool_worker, and marks failed inference unavailable', () => {
    const toolRole = makeTestRole({ id: 'ops/tool', name: 'tool', adapter: 'tool_worker', capability: null, allowed_workers: ['builtin:tool_worker'] });
    const modelRole = makeTestRole({ id: 'coding/scout', name: 'scout', adapter: 'generic_agent', capability: 'code_reasoning', allowed_workers: ['builtin:generic_agent'] });

    const failedModelSnapshot: ModelHealthSnapshot = {
      backend: 'local_primary',
      model_id: 'test-model',
      enabled: true,
      status: 'unavailable',
      latency_ms: null,
      supports_tools: true,
      last_checked_at: new Date().toISOString(),
      last_success_at: null,
      consecutive_failures: 1,
      cooldown_until: new Date(Date.now() + 60_000).toISOString(),
      circuit_state: 'open',
      error: 'Inference probe result verification failed',
      verified_at: null,
      verification_source: 'none',
      verification_state: 'failed',
    };

    const profile = buildNodeWorkerHealthProfile({
      backends: [{ ok: true, backend: 'local_primary', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:11434/v1', latencyMs: 5, models: ['test-model'] }],
      roles: [toolRole, modelRole],
      capabilityBindings: { code_reasoning: { backend: 'local_primary', model_id: 'test-model', is_local: true, supports_tools: true } },
      scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
      toolReadiness: {
        ok: false,
        degraded: false,
        state: 'unavailable',
        reason_code: 'tool_sandbox_unavailable',
        sandbox_provider: 'linux_bwrap',
        verified_at: null,
        checked_at: new Date().toISOString(),
        source: 'active_probe',
        latency_ms: 8,
        consecutive_failures: 1,
      },
      modelSnapshots: [failedModelSnapshot],
    });

    // Node Ready stays healthy (control plane alive), while Tool Ready & Worker Ready fail closed!
    assert.equal(profile.readiness_layers?.node.state, 'ready');
    assert.equal(profile.readiness_layers?.tool.state, 'unavailable');
    assert.equal(profile.readiness_layers?.tool.reason_code, 'tool_sandbox_unavailable');
    assert.equal(profile.readiness_layers?.worker.state, 'unavailable');

    const toolEval = evaluateRoleWorkerCandidate({ role: toolRole, profile });
    assert.equal(toolEval.state, 'not_ready');
    assert.equal(toolEval.reasonCode, 'tool_sandbox_unavailable');

    const modelEval = evaluateRoleWorkerCandidate({ role: modelRole, profile });
    assert.equal(modelEval.state, 'not_ready');
    assert.equal(modelEval.reasonCode, 'bound_model_inference_failed');
  });

  it('P29.4: routing prefers verified inference nodes over reachable_unverified nodes and supports strict minWorkerVerification gate', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-p29-route-'));
    try {
      const role = makeTestRole({ id: 'coding/scout', name: 'scout', adapter: 'generic_agent', capability: 'code_reasoning', allowed_workers: ['builtin:generic_agent'] });
      const nowIso = new Date().toISOString();

      const unverifiedProfile = buildNodeWorkerHealthProfile({
        backends: [{ ok: true, backend: 'local_primary', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:11434/v1', latencyMs: 5, models: ['m1'] }],
        roles: [role],
        capabilityBindings: { code_reasoning: { backend: 'local_primary', model_id: 'm1', is_local: true, supports_tools: true } },
        scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
        sampledAt: nowIso,
      });
      assert.equal(unverifiedProfile.readiness_layers?.worker.state, 'reachable_unverified');

      const verifiedProfile = buildNodeWorkerHealthProfile({
        backends: [{ ok: true, backend: 'local_primary', driver: 'openai_compat', baseUrl: 'http://127.0.0.1:11434/v1', latencyMs: 5, models: ['m1'] }],
        roles: [role],
        capabilityBindings: { code_reasoning: { backend: 'local_primary', model_id: 'm1', is_local: true, supports_tools: true } },
        scheduler: { activeModel: 0, effectiveModelLimit: 2, activeTool: 0, activeToolLimit: 4, queuedTotal: 0, maxQueueSize: 16 },
        modelSnapshots: [{
          backend: 'local_primary',
          model_id: 'm1',
          enabled: true,
          status: 'healthy',
          latency_ms: 120,
          supports_tools: true,
          last_checked_at: nowIso,
          last_success_at: nowIso,
          verified_at: nowIso,
          verification_source: 'active_probe',
          verification_state: 'verified',
          consecutive_failures: 0,
          cooldown_until: null,
          circuit_state: 'closed',
          error: null,
        }],
        sampledAt: nowIso,
      });
      assert.equal(verifiedProfile.readiness_layers?.worker.state, 'verified');

      // Strict gate rejects unverified but accepts verified
      const strictUnverified = evaluateRoleWorkerCandidate({
        role,
        profile: unverifiedProfile,
        minWorkerVerification: 'verified',
      });
      assert.equal(strictUnverified.state, 'not_ready');
      assert.equal(strictUnverified.reasonCode, 'worker_inference_unverified');

      const strictVerified = evaluateRoleWorkerCandidate({
        role,
        profile: verifiedProfile,
        minWorkerVerification: 'verified',
      });
      assert.equal(strictVerified.state, 'ready');
      assert.equal(strictVerified.selectedWorker?.verificationState, 'verified');

      // NodeFederationManager picks verified remote peer over equally loaded unverified local node
      const federation = new NodeFederationManager(
        path.join(tmp, 'nodes.yaml'),
        { localNodeId: 'hub-local' },
      );
      await federation.saveNode({
        id: 'peer-verified',
        title: 'Verified Peer',
        url: 'http://127.0.0.1:18790',
        trust_zone: 'private_lan',
        allow_private_http: true,
        priority: 0,
      });

      // Stub probeAllNodes to return peer-verified with verifiedProfile
      (federation as unknown as { probeAllNodes: () => Promise<unknown[]> }).probeAllNodes = async () => [{
        node: federation.getNode('peer-verified')!,
        online: true,
        latencyMs: 5,
        checkedAt: nowIso,
        health: { state: 'ready', reason_code: 'health_ready', sampled_at: nowIso, checked_at: nowIso, last_seen_at: nowIso, heartbeat_state: 'fresh' },
        info: {
          node_id: 'peer-verified',
          profile: 'default',
          version: '0.9.4',
          pressure_level: 'normal',
          active_model_workers: 0,
          effective_model_limit: 2,
          active_tool_workers: 0,
          max_tool_workers: 4,
          queued_jobs: 0,
          max_queue_size: 16,
          backends_ok: true,
          capabilities: ['code_reasoning'],
          enabled_roles: ['coding/scout'],
          readonly_roles: ['coding/scout'],
          timestamp: nowIso,
          worker_health: verifiedProfile,
        },
      }];

      const decision = await federation.selectBestNodeForRole({
        role,
        localStats: {
          pressureLevel: 'normal',
          activeModelWorkers: 0,
          effectiveModelLimit: 2,
          activeToolWorkers: 0,
          maxToolWorkers: 4,
          queuedJobs: 0,
          backendsOk: true,
          workerHealth: unverifiedProfile,
        },
      });
      assert.equal(decision.target, 'peer-verified', 'Verified inference peer should outrank unverified local node');

      // Fleet verification projects readiness_layers cleanly and Dashboard UI renders 3-tier badges
      const fleetReport = buildFleetHealthVerification({
        hubNodeId: 'hub-local',
        localEdition: getDefaultEditionProfile('pro'),
        localPressure: 'normal',
        localWorkerHealth: verifiedProfile,
        remoteProbes: [],
      });
      assert.equal(fleetReport.nodes[0]?.readiness_layers?.worker.state, 'verified');
      const uiScript = renderNodeControlPlaneClientScript();
      assert.ok(uiScript.includes('readiness_layers'), 'node-ops UI should render readiness_layers badges');
      assert.ok(uiScript.includes('推理已验真'), 'node-ops UI should include Chinese Worker verified badge label');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
