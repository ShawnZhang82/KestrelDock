#!/usr/bin/env node
import { spawn as spawnChild, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Explicit P10.6 security regression allowlist. Keep this list narrow, reviewed,
// and fail-closed: a missing compiled test must fail the gate rather than silently
// reducing coverage. The full suite remains the default when --security is absent.
export const SECURITY_TEST_FILES = Object.freeze([
  'unit/review-batch1-safety.test.js',
  'integration/review-oauth-gateway.test.js',
  'integration/review-batch2-chat-and-workflows.test.js',
  'unit/review-batch3-services.test.js',
  'unit/review-batch4-sse.test.js',
  'unit/writer-approval-guard.test.js',
  'unit/json-view-model.test.js',
  'unit/json-viewer-adoption.test.js',
  'unit/ops-restart-hardening.test.js',
  'integration/workflow-run-delete.test.js',
  'unit/hub-cache-warm-manifest.test.js',
  'unit/hub-self-update-runtime.test.js',
  'unit/upgrade-job-lifecycle.test.js',
  'unit/upgrade-job-ui-model.test.js',
  'integration/release-upgrade-proxy.test.js',
  'unit/form-control-height-uniform.test.js',
  'unit/acp-output-filter.test.js',
  'unit/modal-dialog-forms.test.js',
  'integration/team-run-archive-delete.test.js',
  'unit/team-chat-navigation-model.test.js',
  'unit/group-chat-store.test.js',
  'unit/group-chat-orchestrator.test.js',
  'integration/group-chat-routes.test.js',
  'unit/group-chat-ui-model.test.js',
  'role-policy/policy.test.js',
  'integration/workflow-hard-delete.test.js',
  'integration/workflow-binding-preflight-api.test.js',
  'unit/workflow-binding-preflight.test.js',
  'unit/workflow-nested-path.test.js',
  'unit/workflow-v3-model.test.js',
  'unit/dashboard-v3-phase1-models.test.js',
  'unit/dashboard-v3-phase2-models.test.js',
  'unit/dashboard-v3-phase3-governance.test.js',
  'unit/dashboard-v3-phase4a-work-fleet.test.js',
  'unit/dashboard-v3-retire-legacy.test.js',
  'unit/general-assistant-enhancement.test.js',
  'unit/markdown-rendering.test.js',
  'unit/chat-project-workspace.test.js',
  'integration/agent-quality-store.test.js',
  'integration/general-assistant-chat.test.js',
  'integration/ops-agent-registry.test.js',
  'integration/agent-registry-audit.test.js',
  'integration/dispatcher.test.js',
  'integration/external-workers.test.js',
  'integration/installer.test.js',
  'integration/mcp-pool.test.js',
  'integration/phase4-cross-platform.test.js',
  'integration/remote-federation.test.js',
  'integration/reviewer-hardening.test.js',
  'integration/retry-affinity.test.js',
  'integration/role-groups.test.js',
  'integration/state-store.test.js',
  'integration/tester.test.js',
  'integration/web.test.js',
  'integration/writer-approval.test.js',
  'unit/agent-overlay-and-hierarchy.test.js',
  'unit/agent-hierarchy-routes.test.js',
  'unit/role-blueprint-crud-and-tombstone.test.js',
  'unit/skills-crud-api.test.js',
  'unit/assistant-subagent-delegation.test.js',
  'unit/agent-workbench-domain.test.js',
  'unit/lifecycle-manager.test.js',
  'unit/lifecycle-policy.test.js',
  'unit/log-manager.test.js',
  'unit/role-queue-policy.test.js',
  'unit/run-asset-registry.test.js',
  'unit/agent-capability-profile.test.js',
  'unit/agent-registry.test.js',
  'unit/agent-routing.test.js',
  'unit/agent-workflow.test.js',
  'unit/agent-quality-metrics.test.js',
  'unit/ops-hub-client.test.js',  'unit/sandbox-cleanup.test.js',
  'unit/ops-query-tools.test.js',
  'integration/ops-chat-tools-isolation.test.js',
  'integration/ops-cli.test.js',
  'integration/workflow-session-attribution.test.js',
  'unit/chat-workflow-card-scope.test.js',
  'unit/chat-workflow-launch.test.js',
  'unit/ops-consult.test.js',
  'unit/chat-ops-consult-messages.test.js',
  'unit/ops-deployment-info.test.js',
  'integration/chat-workflow-launch-api.test.js',
  'unit/sandbox-paths.test.js',
  'unit/sandbox-tempdir.test.js',
  'unit/scheduler-recovery.test.js',
  'unit/secret-hygiene.test.js',
  'integration/ops-autonomy-api.test.js',
  'unit/ops-autonomy-policy.test.js',
  'unit/ops-autonomy-view-model.test.js',
  'unit/ops-execute-core.test.js',
  'unit/task-recovery.test.js',
  'unit/tool-permissions.test.js',
  'unit/node-capability-authorization-boundary.test.js',
  'unit/node-capability-matching.test.js',
  'unit/node-capabilities.test.js',
  'unit/node-capability-requirements.test.js',
  'unit/node-capability-sources.test.js',
  'unit/node-capability-probes.test.js',
  'unit/node-capability-query.test.js',
  'unit/node-capability-hard-requirements.test.js',
  'unit/node-federation-health.test.js',
  'integration/node-capability-query-api.test.js',
  'unit/module-boundaries.test.js',
  'unit/edition-profile.test.js',
  'unit/runtime-edition.test.js',
  'unit/mcp-tool-groups.test.js',
  'unit/role-layers.test.js',
  'integration/artifact-stream.test.js',
  'integration/dashboard-auth.test.js',
  'integration/mixed-edition-federation.test.js',
  'integration/projects.test.js',
  'unit/deployment-profile.test.js',
  'unit/deployment-transport.test.js',
  'unit/node-federation-deployment-transport.test.js',
  'unit/ops-deployment-runtime.test.js',
  'unit/deployment-platform-p13-8.test.js',
  'unit/p14-task-contract.test.js',
  'unit/p14-agent-runtime-state.test.js',
  'unit/p14-delegation-guard.test.js',
  'unit/p14-context-assembler.test.js',
  'unit/p14-result-verifier.test.js',
  'integration/p14-execution-fabric.test.js',
  'integration/p14-agent-ops-ui.test.js',
  'unit/p15-workflow-definition.test.js',
  'unit/p15-workflow-versioning.test.js',
  'unit/p15-workflow-runtime-policy.test.js',
  'unit/p15-artifact-lineage.test.js',
  'unit/p15-quality-gates.test.js',
  'integration/p15-workflow-platform.test.js',
  'unit/p19-hygiene-and-backup.test.js',
  'unit/ops-sandbox-quarantine.test.js',
  'integration/p19-stability-failover.test.js',
  'integration/p17-hub-node-switcher-and-fleet.test.js',
  'unit/user-backends.test.js',
  'integration/p18-dashboard-control-plane-v2.test.js',
  'integration/p20-role-multi-worker.test.js',
  'integration/p20-fleet-and-bulk-bind.test.js',
  'unit/p21-workflow-bundle.test.js',
  'integration/p21-dashboard-bundle-share.test.js',
  'integration/release-updater.test.js',
  'integration/subagent-stores.test.js',
  'unit/delegation-context-budget.test.js',
  'unit/subagent-instance-registry.test.js',
  'unit/subagent-delegation-spec.test.js',
  'integration/subagent-proposals-api.test.js',
  'unit/subagent-policy-config.test.js',
  'unit/permission-profile-p462.test.js',
  'unit/subagent-card-model.test.js',
  'unit/subagent-proposal-wait.test.js',
  'integration/subagent-proposal-recovery.test.js',
  'integration/ops-autonomy-repository.test.js',
  'integration/ops-hub-mcp-tools.test.js',
  'integration/ops-preflight-scheduler.test.js',
  'integration/ops-tool-worker-tools.test.js',
  'unit/ops-workflow-templates.test.js',
  'integration/ops-builtin-assets.test.js',
  'integration/ops-workflows-engine.test.js',
  'unit/fleet-local-label.test.js',
  'integration/chat-thread-manage.test.js',
  'unit/chat-thread-menu-model.test.js',
  'unit/rail-scroll-css.test.js',
  'integration/chat-session-link.test.js',
  'unit/chat-link-view-model.test.js',
  'integration/dispatch-batch-federation.test.js',
  'integration/audit-fixes-v071.test.js',
  'unit/p22-resilient-router.test.js',
  'integration/p22-probing-and-pi-proxy.test.js',
  'unit/windows-sandbox.test.js',
  'unit/windows-probes.test.js',
  'unit/remote-restart.test.js',
  'unit/linux-sandbox-broker.test.js',
  'unit/windows-deployment-adapter.test.js',
  'unit/p24-adaptive-placement-and-tool-sync.test.js',
  'integration/p24-workflow-fleet-sync-api.test.js',
  'unit/p25-worker-readiness-and-auth.test.js',
  'integration/p25-cli-worker-circuit-breaker.test.js',
  'unit/worker-health.test.js',
  'unit/resource-aware-scheduling.test.js',
  'unit/p27-role-fallback-plans.test.js',
  'unit/p27-worker-candidates.test.js',
  'integration/p27-worker-aware-routing.test.js',
  'integration/p27-degradation.test.js',
  'integration/p27-observability.test.js',
  'unit/release-pointer.test.js',
  'unit/remote-deployment-ops.test.js',
  'unit/release-upgrade-deployment-core.test.js',
  'unit/fleet-rollout-scheduler.test.js',
  'unit/managed-installer.test.js',
  'unit/p28-role-first-and-fallback.test.js',
  'integration/p28-ephemeral-dag-and-remediation.test.js',
  'unit/p29-layered-readiness.test.js',
  'unit/worker-inference-modes.test.js',
  'integration/worker-inference-modes.test.js',
  'unit/release-download-grant.test.js',
  'integration/hub-release-cache.test.js',
  'unit/p0-review-hardening.test.js',
  'unit/session-deletion-service.test.js',
  'unit/role-skills.test.js',
  'integration/p32-role-skills-api.test.js',
  'unit/p33-mcp-scoping-and-guards.test.js',
  'unit/p35-agent-scheduler.test.js',
  'integration/p35-schedules-api.test.js',
  'unit/p36-agent-profiles-and-compete.test.js',
  'unit/p37-blackboard-and-delegation.test.js',
  'unit/p38-agent-teams-and-arena.test.js',
  'integration/p38-command-center-api.test.js',
  'unit/p39-agent-full-customization.test.js',
  'unit/p40-agent-workflow-synergy.test.js',
  'integration/p40-synergy-api.test.js',
  'unit/p40-review-bugfixes.test.js',
  'integration/p41-dashboard-v3.test.js',
  'unit/dashboard-v3-data-contracts.test.js',
  'unit/dashboard-v3-agent-lifecycle.test.js',
  'unit/pi-worker-synthesis-and-loop.test.js',
  'unit/pi-mcp-bridge.test.js',
  'unit/group-live-progress.test.js',
  'unit/cli-worker-acp-permission.test.js',
  'unit/cross-node-group-chat.test.js',
  'unit/federation-agent-directory.test.js',
  'unit/dashboard-e2e-domain.test.js',
  'unit/dashboard-e2e-workflow.test.js',
  'unit/daily-assistant-policy.test.js',
  'unit/daily-chat-domain.test.js',
  'unit/chat-working-status.test.js',
  'unit/review-v014-p46-hardening.test.js',
  'unit/storage-metrics-redesign.test.js',
  'unit/dashboard-ux-polish.test.js',
  'unit/agent-chat-tree.test.js',
  'unit/two-tier-settings-and-oob.test.js',
  'unit/agent-display.test.js',
  'unit/agent-persona-identity.test.js',
  'unit/agent-capability-ceiling.test.js',
  'unit/agent-persona-update.test.js',
  'unit/agent-persona-chat-labels.test.js',
  'unit/agent-persona-payload.test.js',
  'unit/subagent-proposal-contract-inheritance.test.js',
  'unit/chat-file-attachments.test.js',
  'unit/chat-default-workspace.test.js',
  'unit/p48-arena-governance-and-interrogate.test.js',
  'unit/p48-decision-trail-and-gates.test.js',
  'unit/p48-project-verification.test.js',
  'unit/p48-reasoning-budget-and-contract.test.js',
  'unit/p48-prompt-hygiene-and-formal-specs.test.js',
  'unit/p48-dashboard-ui-integration.test.js',
  'unit/p51-security-and-hardening.test.js',
  'unit/review-v014-p51-hardening.test.js',
  'unit/p52-quality-verifiers-and-budget.test.js',
  'unit/p53-handoff-steering-and-memory.test.js',
  'unit/p54-federation-streaming-quality-and-failover.test.js',
  'unit/p55-eval-distill-and-analytics.test.js',
  'unit/review-v014-p55-hardening.test.js',
  'unit/functional-closure-p52-p55.test.js',
  'unit/p56-closure-and-self-healing.test.js',
  'unit/bug-hardening-111-119.test.js',
  'unit/bug-hardening-120-125.test.js',
  'unit/bug-hardening-126-130.test.js',
  'unit/bug-hardening-131-134.test.js',
  'unit/bug-hardening-135-137.test.js',
  'unit/bug-hardening-138-151.test.js',
  'unit/p58-p59-streaming-rollback-kdk.test.js',
  'unit/p58-ux-enhancements.test.js',
  'unit/p60-onboarding-and-oob.test.js',
  'unit/p61-builtin-agents-skills-templates.test.js',
  'unit/p62-worker-decoupling-and-dynamic-channels.test.js',
  'unit/p63-chat-attachments-compaction-fork.test.js',
  'unit/p64-independent-mcp-and-parallel-delegation.test.js',
  'unit/mcp-remote-shell-and-instructions.test.js',
  'unit/cli-update-command.test.js',
]);

/**
 * Hermetic test runner: isolates unit & integration tests from the user's live
 * `~/.kestreldock/roles` and `~/.kestreldock/mcp_servers.yaml` overrides.
 *
 * Phase 2 isolation: every compiled test file gets its own temporary config
 * root (KESTRELDOCK_AGENTS_FILE, KESTRELDOCK_MCP_SERVERS_FILE,
 * KESTRELDOCK_USER_ROLES_DIR) so files can never observe each other's state.
 * Files run strictly serially (--test-concurrency=1); a failing file is
 * recorded and the remaining files still execute. Each per-file root is
 * removed after its file finishes, including spawn-error, non-zero-exit and
 * thrown-exception paths.
 */

export function collectTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, out);
    } else if (entry.name.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Resolve and validate the selected test files. Throws when a selected file is
 * missing or resolves outside the compiled tests root (fail-closed).
 */
export function selectTestFiles({ securityMode = false, distTestsRoot = path.resolve('dist', 'tests') } = {}) {
  const testFiles = securityMode
    ? SECURITY_TEST_FILES.map((relativePath) => path.resolve(distTestsRoot, relativePath))
    : collectTestFiles(distTestsRoot).sort();
  const missingTestFiles = testFiles.filter((file) => !fs.existsSync(file));
  const outsideTestFiles = testFiles.filter((file) => !file.startsWith(`${distTestsRoot}${path.sep}`));
  if (missingTestFiles.length > 0 || outsideTestFiles.length > 0) {
    throw new Error(
      `Test selection is invalid. Missing: ${missingTestFiles.map((file) => path.relative(distTestsRoot, file)).join(', ') || 'none'}; outside root: ${outsideTestFiles.length}`,
    );
  }
  return testFiles;
}

/**
 * Create a per-file temporary config root plus the env overrides that point
 * every KestrelDock state path inside it. The root lives under safeTmpBase so
 * worker sandboxes (which restrict host /tmp) keep working. No seed data is
 * required: the registry, role manager and MCP config all treat absent files
 * as empty and create their own state on demand.
 */
export function createFileEnv(safeTmpBase) {
  const root = fs.mkdtempSync(path.join(safeTmpBase, '.kestreldock-test-env-'));
  const tmpDir = path.join(root, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const env = {
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    KESTRELDOCK_USER_ROLES_DIR: path.join(root, 'roles'),
    KESTRELDOCK_USER_SKILLS_DIR: path.join(root, 'skills'),
    KESTRELDOCK_MCP_SERVERS_FILE: path.join(root, 'mcp_servers.yaml'),
    KESTRELDOCK_AGENTS_FILE: path.join(root, 'agents.yaml'),
    KESTRELDOCK_BACKENDS_FILE: path.join(root, 'backends.yaml'),
    KESTRELDOCK_NODES_FILE: path.join(root, 'nodes.yaml'),
  };
  return { root, env };
}

export function cleanupFileEnv(root) {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

/**
 * Run each test file serially in its own isolated env root. Returns the final
 * process exit code (0 = all passed, 1 = at least one failure). `spawn` is
 * injectable for regression tests; it must behave like child_process.spawnSync.
 */
export function runTestFiles(
  testFiles,
  {
    baseEnv = process.env,
    safeTmpBase = fs.realpathSync(process.cwd()),
    spawn = spawnSync,
    cleanup = cleanupFileEnv,
  } = {},
) {
  let failed = 0;
  let activeRoot = null;
  const handleAbortSignal = (signal) => {
    if (activeRoot) {
      try {
        cleanup(activeRoot);
      } catch {
        // Best-effort cleanup on abort signal
      }
      activeRoot = null;
    }
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    process.exit();
  };
  process.once('SIGINT', handleAbortSignal);
  process.once('SIGTERM', handleAbortSignal);

  try {
    for (const file of testFiles) {
      const { root, env } = createFileEnv(safeTmpBase);
      activeRoot = root;
      try {
        const res = spawn(process.execPath, ['--test', '--test-concurrency=1', file], {
          stdio: 'inherit',
          env: { ...baseEnv, ...env },
        });
        if (res.error) {
          console.error(`[runner] spawn error for ${file}: ${res.error.message ?? res.error}`);
          failed += 1;
        } else if ((res.status ?? 1) !== 0) {
          failed += 1;
        }
      } catch (err) {
        console.error(`[runner] unexpected error for ${file}: ${err?.message ?? err}`);
        failed += 1;
      } finally {
        activeRoot = null;
        try {
          cleanup(root);
        } catch (err) {
          console.error(`[runner] cleanup error for ${file}: ${err?.message ?? err}`);
          failed += 1;
        }
      }
    }
  } finally {
    process.off('SIGINT', handleAbortSignal);
    process.off('SIGTERM', handleAbortSignal);
  }
  return failed > 0 ? 1 : 0;
}

export const DEFAULT_MAX_AUTO_JOBS = 4;
export const MAX_TEST_JOBS = 16;

export function getDefaultJobs() {
  const cpus =
    typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(cpus || 1, DEFAULT_MAX_AUTO_JOBS));
}

function parsePositiveJobsValue(raw, sourceLabel) {
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${sourceLabel} value '${raw}': expected integer between 1 and ${MAX_TEST_JOBS}`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < 1 || parsed > MAX_TEST_JOBS) {
    throw new Error(`Invalid ${sourceLabel} value '${raw}': expected integer between 1 and ${MAX_TEST_JOBS}`);
  }
  return parsed;
}

/**
 * Parse file-level test concurrency from CLI args (--jobs=N, --jobs N, -j N, -jN)
 * or KDK_TEST_JOBS env var. Defaults to min(availableParallelism, 4).
 */
export function parseJobsOption(
  argv = process.argv.slice(2),
  env = process.env,
  defaultJobs = getDefaultJobs(),
) {
  let cliValue;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--jobs' || arg === '-j') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`Missing value after ${arg}`);
      }
      cliValue = next;
      i += 1;
    } else if (arg.startsWith('--jobs=')) {
      cliValue = arg.slice('--jobs='.length);
    } else if (/^-j.+$/.test(arg)) {
      cliValue = arg.slice(2);
    }
  }
  if (cliValue !== undefined) {
    return parsePositiveJobsValue(cliValue, '--jobs');
  }
  if (env?.KDK_TEST_JOBS !== undefined && String(env.KDK_TEST_JOBS).trim() !== '') {
    return parsePositiveJobsValue(env.KDK_TEST_JOBS, 'KDK_TEST_JOBS');
  }
  return defaultJobs;
}

/**
 * Run test files concurrently across up to `jobs` isolated worker processes.
 * Each file receives its own `.kestreldock-test-env-XXXXXX` config + TMPDIR root
 * and runs internally with `--test-concurrency=1`. Stdout/stderr per file are
 * buffered and flushed atomically on completion to keep TAP output intact.
 */
export async function runTestFilesConcurrent(
  testFiles,
  {
    jobs = getDefaultJobs(),
    baseEnv = process.env,
    safeTmpBase = fs.realpathSync(process.cwd()),
    spawnAsync = spawnChild,
    cleanup = cleanupFileEnv,
    writeStdout = (chunk) => process.stdout.write(chunk),
    writeStderr = (chunk) => process.stderr.write(chunk),
  } = {},
) {
  if (testFiles.length === 0) return 0;
  const concurrency = Math.max(1, Math.min(jobs, testFiles.length));
  let nextIndex = 0;
  let failed = 0;
  const activeRoots = new Set();
  const activeChildren = new Set();

  const handleAbortSignal = (signal) => {
    for (const child of activeChildren) {
      try {
        child.kill?.('SIGTERM');
      } catch {
        // Best-effort child termination
      }
    }
    for (const root of activeRoots) {
      try {
        cleanup(root);
      } catch {
        // Best-effort cleanup on abort signal
      }
    }
    activeRoots.clear();
    process.exitCode = signal === 'SIGINT' ? 130 : 143;
    process.exit();
  };
  process.once('SIGINT', handleAbortSignal);
  process.once('SIGTERM', handleAbortSignal);

  async function runOne(file) {
    const { root, env } = createFileEnv(safeTmpBase);
    activeRoots.add(root);
    const stdoutChunks = [];
    const stderrChunks = [];
    try {
      const result = await new Promise((resolve) => {
        let child;
        try {
          child = spawnAsync(process.execPath, ['--test', '--test-concurrency=1', file], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...baseEnv, ...env },
          });
        } catch (err) {
          resolve({ thrown: err });
          return;
        }
        activeChildren.add(child);
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          activeChildren.delete(child);
          resolve(outcome);
        };
        child.stdout?.on('data', (chunk) => stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
        child.stderr?.on('data', (chunk) => stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
        child.once('error', (err) => finish({ error: err }));
        child.once('close', (code) => finish({ status: code }));
      });

      if (stdoutChunks.length > 0) writeStdout(Buffer.concat(stdoutChunks).toString('utf8'));
      if (stderrChunks.length > 0) writeStderr(Buffer.concat(stderrChunks).toString('utf8'));

      if (result.thrown) {
        console.error(`[runner] unexpected error for ${file}: ${result.thrown?.message ?? result.thrown}`);
        failed += 1;
      } else if (result.error) {
        console.error(`[runner] spawn error for ${file}: ${result.error.message ?? result.error}`);
        failed += 1;
      } else if ((result.status ?? 1) !== 0) {
        failed += 1;
      }
    } finally {
      activeRoots.delete(root);
      try {
        cleanup(root);
      } catch (err) {
        console.error(`[runner] cleanup error for ${file}: ${err?.message ?? err}`);
        failed += 1;
      }
    }
  }

  try {
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const index = nextIndex;
        if (index >= testFiles.length) return;
        nextIndex += 1;
        await runOne(testFiles[index]);
      }
    });
    await Promise.all(workers);
  } finally {
    process.off('SIGINT', handleAbortSignal);
    process.off('SIGTERM', handleAbortSignal);
  }
  return failed > 0 ? 1 : 0;
}

const isMain =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const argv = process.argv.slice(2);
    const securityMode = argv.includes('--security');
    const jobs = parseJobsOption(argv, process.env);
    const testFiles = selectTestFiles({ securityMode });
    if (securityMode) {
      console.log(`[security] Running ${testFiles.length} allowlisted security regression files`);
    }
    if (jobs <= 1) {
      process.exitCode = runTestFiles(testFiles);
    } else {
      console.log(`[runner] Running ${testFiles.length} test files with jobs=${jobs}`);
      process.exitCode = await runTestFilesConcurrent(testFiles, { jobs });
    }
  } catch (err) {
    console.error(`[runner] ${err?.message ?? err}`);
    process.exitCode = 1;
  }
}
