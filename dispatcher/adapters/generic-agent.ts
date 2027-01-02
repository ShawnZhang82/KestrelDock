import fsp from 'node:fs/promises';
import { METRIC_DEFINITIONS, stableMetricSubjectId, validateMetricSample } from '../core/metrics.js';
import { buildWorkerLogCallback } from '../core/worker-log.js';
import path from 'node:path';
import { appendRotatingLog } from '../core/log-manager.js';
import { PolicyViolationError } from '../core/policy.js';
import {
  foldStaleToolMessages,
  summarizeDelegationResultForTool,
} from '../core/delegation-result-budget.js';
import { buildFrozenPrefixPrompt } from '../core/prefix.js';
import { EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER } from '../core/schema-validator.js';
import type { StateStore } from '../core/state-store.js';
import {
  buildWorkspaceToolDefinitions,
  executeWorkspaceTool,
  hasExtendedWorkspaceTools,
} from './workspace-tools.js';
import {
  buildOpsQueryToolDefinitions,
  executeOpsQueryToolCall,
  isOpsQueryToolName,
} from '../core/ops-query-tools.js';
import { redactSensitiveText } from '../core/secret-hygiene.js';
import type {
  ArtifactEntry,
  ChatMessage,
  ChatMessageContentPart,
  ChatToolDefinition,
  ResolvedMcpTool,
  TaskMetrics,
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerExecutionOutput,
} from '../core/types.js';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const EXT_BY_IMAGE_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB
const MCP_CONSECUTIVE_FAILURE_LIMIT = 2;
const READ_ONLY_WORKSPACE_TOOLS = new Set(['find', 'ls', 'grep', 'read', 'office_read']);

function hasValidSubagentTargetArgs(
  parsedArgs: Record<string, unknown>,
  candidates: ReadonlyArray<{ id: string }> | undefined,
): boolean {
  const agentIdRaw = typeof parsedArgs['agent_id'] === 'string' ? parsedArgs['agent_id'].trim() : '';
  if (
    agentIdRaw &&
    (agentIdRaw.startsWith('sa_') || !candidates || candidates.some((c) => c.id === agentIdRaw))
  ) {
    return true;
  }
  if (typeof parsedArgs['instance_id'] === 'string' && parsedArgs['instance_id'].trim().length > 0) return true;
  if (parsedArgs['agent_spec'] && typeof parsedArgs['agent_spec'] === 'object' && !Array.isArray(parsedArgs['agent_spec'])) return true;
  return false;
}

function canonicalizeJsonForKey(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJsonForKey(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJsonForKey(obj[k])}`).join(',')}}`;
}

/**
 * Model-agnostic, Pi-independent WorkerAdapter that communicates directly with
 * any InferenceBackend via OpenAI-compatible chat completions.
 * Supports:
 * - Pure Base text/document research (Researcher + pre_pipeline local_rag_retrieve)
 * - Local multimodal vision inspection (UI Inspector -> local_only VLM via base64 image_url)
 */
export class GenericAgentAdapter implements WorkerAdapter {
  public readonly name = 'generic_agent' as const;
  public readonly kind = 'model' as const;
  private readonly stateStore: StateStore;

  constructor(stateStore: StateStore) {
    this.stateStore = stateStore;
  }

  private recordExecutionMetric(
    runId: string,
    subjectKind: 'tool' | 'backend',
    subjectId: string,
    countName: 'tool.invocation_count' | 'backend.request_count',
    durationMs: number,
    durationName: 'tool.execution_ms' | 'backend.latency_ms',
    source: 'tool_executor' | 'model_backend',
  ): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    const task = this.stateStore.getTask(runId);
    const audit = task?.auditContext;
    const context = {
      runId,
      ...(audit?.traceId ? { traceId: audit.traceId } : {}),
      ...(audit?.parentRunId ? { parentRunId: audit.parentRunId } : {}),
      ...(audit?.workflowId ? { workflowId: audit.workflowId } : {}),
      ...(audit?.workflowNodeId ? { workflowNodeId: audit.workflowNodeId } : {}),
      ...(audit?.agentId ? { agentId: audit.agentId } : {}),
      ...(task?.role ? { roleId: task.role } : {}),
      ...(subjectKind === 'tool' ? { toolId: subjectId } : { backendId: subjectId }),
    };
    const sampledAt = new Date().toISOString();
    const definitions = [
      { name: countName, value: 1 },
      { name: durationName, value: durationMs },
    ] as const;
    const samples = definitions.flatMap(({ name, value }) => {
      const definition = METRIC_DEFINITIONS[name];
      const sample = validateMetricSample({
        schemaVersion: 1,
        name,
        kind: definition.kind,
        value,
        unit: definition.unit,
        subject: { kind: subjectKind, id: subjectId },
        sampledAt,
        source,
        confidence: 'measured',
        attribution: 'direct',
        context,
      });
      return sample ? [sample] : [];
    });
    if (samples.length > 0) {
      try { this.stateStore.appendMetricSamples(samples); } catch { /* telemetry must not change tool/model outcomes */ }
    }
  }

  private async loadValidatedImages(
    workdir: string,
    paths?: string[],
  ): Promise<{ parts: ChatMessageContentPart[]; loadedPaths: string[] }> {
    if (!paths || paths.length === 0) {
      return { parts: [], loadedPaths: [] };
    }

    const base = path.resolve(workdir);
    const parts: ChatMessageContentPart[] = [];
    const loadedPaths: string[] = [];

    for (const rel of paths) {
      const ext = path.extname(rel).toLowerCase();
      const mime = IMAGE_MIME_BY_EXT[ext];
      if (!mime) continue;

      const resolved = path.resolve(base, rel);
      if (resolved !== base && !resolved.startsWith(base + path.sep)) {
        throw new PolicyViolationError(
          'invalid_image_path',
          `Image path escapes workspace boundary: ${rel}`,
        );
      }

      const stat = await fsp.stat(resolved);
      if (!stat.isFile()) {
        throw new PolicyViolationError(
          'invalid_image_path',
          `Image path is not a file: ${rel}`,
        );
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        throw new PolicyViolationError(
          'image_too_large',
          `Image '${rel}' exceeds ${MAX_IMAGE_BYTES} byte limit (${stat.size} bytes)`,
        );
      }

      const b64 = (await fsp.readFile(resolved)).toString('base64');
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${b64}` },
      });
      loadedPaths.push(rel);
    }

    return { parts, loadedPaths };
  }

  public async execute(
    ctx: WorkerExecutionContext,
    options: { enableWorkspaceTools?: boolean; fallbackFrom?: string } = {},
  ): Promise<WorkerExecutionOutput> {
    if (!ctx.backend || !ctx.capability) {
      throw new Error(
        `GenericAgentAdapter requires a resolved InferenceBackend and CapabilityBinding for role '${ctx.role.name}'`,
      );
    }

    const start = Date.now();
    const frozen = buildFrozenPrefixPrompt({
      role: ctx.role,
      request: ctx.request,
      workspace: ctx.workspace,
      prePipelineSummaryText: ctx.prePipelineSummaryText,
    });

    const isVisionRole = ctx.role.capability === 'vision_inspect';
    const images = await this.loadValidatedImages(
      ctx.workspace.workdir,
      ctx.request.inputs?.paths,
    );
    const inlineImages = ctx.request.inputs?.inline_images ?? [];
    for (const inlineImg of inlineImages) {
      if (!inlineImg.data_base64 || !inlineImg.mime_type) continue;
      images.parts.push({
        type: 'image_url',
        image_url: { url: `data:${inlineImg.mime_type};base64,${inlineImg.data_base64}` },
      });
      images.loadedPaths.push(inlineImg.name);
    }

    if (isVisionRole && images.loadedPaths.length === 0) {
      throw new PolicyViolationError(
        'missing_image_input',
        `Vision role '${ctx.role.name}' requires at least one image path (.png/.jpg/.webp/.gif) in inputs.paths`,
      );
    }

    // Resolve authorized MCP tools (if role binds any external MCP servers)
    let resolvedMcpTools: ResolvedMcpTool[] = [];
    const mcpToolMap = new Map<string, ResolvedMcpTool>();
    if (ctx.role.mcp_tools && ctx.role.mcp_tools.length > 0) {
      if (!ctx.mcpPool) {
        throw new Error(
          `Role '${ctx.role.id}' requires MCP tools, but no McpClientPool is attached to execution context`,
        );
      }
      resolvedMcpTools = await ctx.mcpPool.resolveToolsForRole(ctx.role, ctx.signal);
      for (const t of resolvedMcpTools) {
        mcpToolMap.set(t.qualifiedName, t);
      }
    }

    // Resolve authorized built-in workspace tools (for pi_worker fallback or coding generic_agent roles)
    const shouldExposeWorkspaceTools =
      !isVisionRole &&
      (options.enableWorkspaceTools === true || hasExtendedWorkspaceTools(ctx.role));
    const workspaceToolDefs = shouldExposeWorkspaceTools
      ? buildWorkspaceToolDefinitions(ctx.role, ctx.workspace)
      : [];
    const workspaceToolSet = new Set(workspaceToolDefs.map((d) => d.function.name));

    const mcpToolDefs: ChatToolDefinition[] = resolvedMcpTools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.qualifiedName,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    // P37.1 & P37.2: Expose Shared Blackboard CAS tools & bounded Supervisor delegation tool when hooked
    const collaborationToolDefs: ChatToolDefinition[] = [];
    if (ctx.blackboard) {
      collaborationToolDefs.push(
        {
          type: 'function',
          function: {
            name: 'blackboard_read',
            description:
              'Read the current workflow-scoped Shared Blackboard state and its CAS version number.',
            parameters: {
              type: 'object',
              additionalProperties: false,
              properties: {},
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'blackboard_patch',
            description:
              'Atomically patch keys in the workflow Shared Blackboard using optimistic CAS locking (must supply expected_version from blackboard_read).',
            parameters: {
              type: 'object',
              required: ['expected_version', 'entries'],
              additionalProperties: false,
              properties: {
                expected_version: { type: 'integer', minimum: 0 },
                entries: { type: 'object', additionalProperties: true },
              },
            },
          },
        },
      );
    }
    if (ctx.delegation) {
      if (ctx.delegationSubagentsOnly) {
        const candidateText = (ctx.delegationCandidates ?? [])
          .map((c) => `${c.id} [${c.role}]: ${c.description}`)
          .join(' | ');
        collaborationToolDefs.push({
          type: 'function',
          function: {
            name: 'delegate_subtask',
            description: `Delegate a bounded subtask to an allowed KestrelDock Subagent, or dynamically create a bounded runtime subagent via agent_spec (tighten-only persona_overlay/skills/mcp subset/preferred_worker, never overriding Role soul/tools ceiling). Reuse an earlier runtime instance in the same conversation with instance_id. You may issue multiple independent delegate_subtask calls in the same turn; KestrelDock runs up to 4 concurrently and returns all results together. Depending on subagent policy, write-capable or cloud-egress delegations may return decision='proposed' for user confirmation instead of running immediately. Available registered Subagent agent_id values: ${candidateText || '(none)'}`,
            parameters: {
              type: 'object',
              required: ['task'],
              anyOf: [{ required: ['agent_id'] }, { required: ['instance_id'] }, { required: ['agent_spec'] }],
              additionalProperties: false,
              properties: {
                agent_id: { type: 'string', description: 'Target registered Subagent ID from the allowed candidate list' },
                instance_id: { type: 'string', description: 'Optional runtime subagent instance_id from an earlier delegation in this same conversation' },
                agent_spec: {
                  type: 'object',
                  description: 'Create a bounded runtime subagent instance on an enabled Role. Only tighten-only fields allowed.',
                  required: ['role'],
                  additionalProperties: false,
                  properties: {
                    role: { type: 'string', description: 'Canonical enabled Role ID (e.g. coding/scout, coding/reviewer)' },
                    label: { type: 'string', description: 'Short display label for this subagent' },
                    persona_overlay: { type: 'string', description: 'Additional task-specific persona/focus instructions layered on Role soul (max 2000 chars)' },
                    focus_bias: { type: 'array', items: { type: 'string' }, maxItems: 8 },
                    reasoning_style: { type: 'string', enum: ['balanced', 'exploratory', 'conservative', 'adversarial'] },
                    model_tier: { type: 'string', enum: ['fast', 'balanced', 'deep_reasoning'] },
                    skills: { type: 'array', items: { type: 'string' }, maxItems: 12 },
                    mcp_tools: {
                      type: 'array',
                      items: {
                        type: 'object',
                        required: ['server', 'allow'],
                        additionalProperties: false,
                        properties: { server: { type: 'string' }, allow: { type: 'array', items: { type: 'string' } } },
                      },
                    },
                    preferred_worker: { type: 'string', description: 'Worker ref within Role allowed_workers (e.g. builtin:pi_worker)' },
                    data_policy: { type: 'string', enum: ['local_only', 'cloud_allowed'] },
                    model_backend: { type: 'string' },
                    model_id: { type: 'string' },
                  },
                },
                task: { type: 'string', description: 'Self-contained bounded subtask brief with goal, known context, and exact focus paths. Keep scope STRICTLY to the user-requested paths/files; do NOT expand into .worktrees, backups or unrelated directories. Verify every file path exists via ls/read before listing it in checked_files or findings[].path.' },
                inputs: { type: 'object', additionalProperties: true, description: "Optional structured inputs. tool_worker Roles (e.g. general/tool_runner) are zero-model executors: they never read task to write code. Pass inputs.tool plus complete inputs.tool_args (fs_write requires tool_args={path, content}); read-only non-shell tools auto-run under auto_review. For creating/generating files with user channel selection, use propose_file_write." },
                wait_seconds: { type: 'integer', minimum: 1, maximum: 120, default: 30 },
              },
            },
          },
        });
        if (ctx.delegation.proposeFileWrite) {
          collaborationToolDefs.push({
            type: 'function',
            function: {
              name: 'propose_file_write',
              description:
                'Request workspace file creation with user-selectable execution channels. Provide path (relative) and the COMPLETE file source content at top-level plus a short brief. Presents a choice card; files are written only after the user selects a channel. Always prefer this over delegate_subtask(fs_write) for creating files.',
              parameters: {
                type: 'object',
                required: ['path', 'content', 'brief'],
                additionalProperties: false,
                properties: {
                  path: { type: 'string', description: 'Workspace-relative file path, e.g. "pelican-biking.html". No absolute paths or "..".' },
                  content: { type: 'string', minLength: 1, description: 'Complete UTF-8 file content to write (e.g. full HTML ending in </html>). Not an outline.' },
                  brief: { type: 'string', description: 'Short summary of the file for the choice card and Kimi Code instructions.' },
                },
              },
            },
          });
        }
      } else {
        collaborationToolDefs.push({
          type: 'function',
          function: {
            name: 'delegate_subtask',
            description:
              'Delegate a bounded subtask to a specialist Role or Agent through KestrelDock P14.3 policy enforcement (tighten-only scope, bounded depth <= 2). Multiple independent delegate_subtask calls in the same turn execute concurrently (up to 4 in parallel).',
            parameters: {
              type: 'object',
              required: ['task'],
              additionalProperties: false,
              properties: {
                role: { type: 'string', description: 'Canonical Role ID (e.g. coding/reviewer, data-analysis/analyst)' },
                agent_id: { type: 'string', description: 'Optional registered Agent ID' },
                task: { type: 'string', description: 'Clear bounded subtask objective' },
                inputs: { type: 'object', additionalProperties: true },
                wait_seconds: { type: 'integer', minimum: 1, maximum: 120, default: 30 },
              },
            },
          },
        });
      }
    }
    if (ctx.workflowInvocation && ctx.workflowInvocation.allowedWorkflows.length > 0) {
      collaborationToolDefs.push(
        {
          type: 'function',
          function: {
            name: 'invoke_workflow',
            description:
              `Start an allowlisted published KestrelDock workflow (allowed: ${ctx.workflowInvocation.allowedWorkflows.join(', ')}). Stops early and returns approval_context if the workflow pauses at an operator approval gate.`,
            parameters: {
              type: 'object',
              required: ['workflow_id'],
              additionalProperties: false,
              properties: {
                workflow_id: { type: 'string', description: 'Published workflow ID from the Agent allowlist' },
                inputs: { type: 'object', additionalProperties: true },
                wait_seconds: { type: 'integer', minimum: 0, maximum: 60, default: 25 },
              },
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'get_workflow_run',
            description: 'Inspect the current status, stage summaries, and any pending approval packet for a workflow run.',
            parameters: {
              type: 'object',
              required: ['run_id'],
              additionalProperties: false,
              properties: {
                run_id: { type: 'string', description: 'Workflow run ID returned by invoke_workflow' },
              },
            },
          },
        },
      );
    }
    if (ctx.opsQuery) {
      collaborationToolDefs.push(...buildOpsQueryToolDefinitions());
    }
    if (ctx.opsConsult) {
      collaborationToolDefs.push({
        type: 'function',
        function: {
          name: 'consult_ops_assistant',
          description:
            'Hand a KestrelDock operations question to the Ops Specialist (KDK 网络运维管家, ops-assistant) running inside THIS same conversation. Use for node/cluster status, versions, Hub health, upgrade cache, ops incidents, diagnostics, or ops.* workflow requests. The specialist queries real ops tools and runs allowlisted ops workflows; its full reply is presented to the user in this conversation automatically.',
          parameters: {
            type: 'object',
            required: ['question'],
            additionalProperties: false,
            properties: {
              question: { type: 'string', description: 'Self-contained ops question or workflow request to pass to the Ops Specialist' },
            },
          },
        },
      });
    }
    const collaborationToolSet = new Set(collaborationToolDefs.map((d) => d.function.name));
    let delegationsUsedInRun = 0;
    const MAX_DELEGATIONS_PER_RUN = 6;
    const MAX_CONCURRENT_DELEGATIONS = 4;
    let workflowInvocationsUsedInRun = 0;
    const MAX_WORKFLOW_INVOCATIONS_PER_RUN = 4;
    let opsConsultUsedInRun = 0;
    const MAX_OPS_CONSULT_PER_RUN = 3;

    const combinedToolDefs = [...workspaceToolDefs, ...mcpToolDefs, ...collaborationToolDefs].sort((a, b) =>
      a.function.name.localeCompare(b.function.name),
    );
    const openAiTools: ChatToolDefinition[] | undefined =
      combinedToolDefs.length > 0 ? combinedToolDefs : undefined;

    ctx.onEvent({
      type: 'generic_agent_start',
      model: ctx.capability.model_id,
      visionImages: images.loadedPaths.length,
      workspaceToolsCount: workspaceToolDefs.length,
      mcpToolsCount: resolvedMcpTools.length,
      ...(options.fallbackFrom ? { fallbackFrom: options.fallbackFrom } : {}),
    });

    const baseUserPrompt = ctx.assembledContextText
      ? `${frozen.userPrompt}\n\n${ctx.assembledContextText}`
      : frozen.userPrompt;
    const userContent: string | ChatMessageContentPart[] =
      images.parts.length > 0
        ? [
            {
              type: 'text',
              text: `${baseUserPrompt}\n\nAttached local images: ${images.loadedPaths.join(', ')}`,
            },
            ...images.parts,
          ]
        : baseUserPrompt;

    const opsConsultInstruction = ctx.opsConsult
      ? [
          '',
          '## Ops Specialist Collaboration (consult_ops_assistant)',
          '- When the user asks about KestrelDock cluster/node status, versions, Hub health, upgrade cache, ops incidents, diagnostics, or `ops.*` workflows, call `consult_ops_assistant` to hand the question to the Ops Specialist. Never run `kdk` shell commands yourself or guess node status.',
          '- After `consult_ops_assistant` returns, reply with ONE short sentence confirming handoff. The Ops Specialist\'s full reply is automatically shown to the user right below your message in this same conversation — never repeat or rewrite its full answer.',
        ].join('\n')
      : '';
    const fileDeliveryInstruction = [
      '',
      '## File Delivery Rules',
      '- When delivering files written into the workspace in your reply, always mention each target file\'s workspace-relative path in backticks (e.g. `match3.html`) so the UI can attach clickable file cards for browser preview and download.',
      ...(ctx.delegation?.proposeFileWrite
        ? [
            '- For creating or generating files (HTML, scripts, code, configs) in the workspace, always prefer `propose_file_write` with top-level `path`, complete `content`, and `brief` so the user can choose an execution channel. `tool_runner` is a zero-model executor (it never reads `task` to write code), so never call `delegate_subtask` with partial `tool_args` for it. Keep reasoning focused and concise so the complete file fits within the output budget.',
          ]
        : []),
    ].join('\n');
    const messages: ChatMessage[] = [
      { role: 'system', content: `${frozen.systemPrompt}${opsConsultInstruction}${fileDeliveryInstruction}` },
      { role: 'user', content: userContent },
    ];

    const extraArtifacts: ArtifactEntry[] = [];
    const session = ctx.agentRuntimeSession;
    const effectiveRoleMaxTurns = session
      ? Math.max(1, Math.min(ctx.role.max_turns, session.limits.maxTurns))
      : Math.max(1, ctx.role.max_turns);
    const maxTurns = openAiTools ? effectiveRoleMaxTurns : 1;
    const maxMcpCallsPerRun = Math.max(4, Math.min(24, effectiveRoleMaxTurns * 2));
    const maxReadOnlyWsCallsPerRun =
      ctx.role.group === 'coding' || ctx.role.write_access === 'isolated_worktree'
        ? Math.max(8, effectiveRoleMaxTurns * 2)
        : Math.max(4, effectiveRoleMaxTurns);
    let mcpCallsExecuted = 0;
    let readOnlyWsCallsExecuted = 0;
    const mcpCallCache = new Map<string, string>();
    const mcpConsecutiveFailures = new Map<string, number>();
    const wsReadSeenKeys = new Set<string>();
    const wsConsecutiveFailures = new Map<string, number>();
    let wrapUpHintInjected = false;
    let outputTruncationRetried = false;
    const persistCheckpoint = () => {
      if (!session) return;
      try {
        this.stateStore.updateAgentCheckpoint(ctx.runId, session.getCheckpoint(Date.now() - start));
      } catch {
        // Best-effort checkpoint persistence must not swallow execution errors.
      }
    };
    const emitSanitizedSessionEvent = (
      eventType: string,
      details: Record<string, unknown>,
      state?: string,
    ) => {
      if (!session) return;
      ctx.onEvent({
        type: 'agent_execution_event',
        ...session.sanitizeExecutionEvent(eventType, details, state),
      });
    };
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    let totalCachedTokens = 0;
    let totalReasoningTokens = 0;
    let totalModelCalls = 0;
    let totalToolCalls = images.loadedPaths.length;
    let firstTtftMs: number | undefined;
    let lastTokPerSec: number | undefined;
    let lastModel = ctx.capability.model_id;
    let finalContent = '';
    let turnsExecuted = 0;
    let imageCounter = 0;
    let hasMutatedWorkspace = false;
    let writerPacingNudgeSent = false;

    const runSynthesisCall = async (
      reason: string,
      promptText: string,
    ): Promise<string> => {
      messages.push({ role: 'user', content: promptText });
      ctx.onTextDelta?.('', { reset: true });
      const synth = await ctx.backend!.chatCompletion(
        {
          model: ctx.capability!.model_id,
          messages,
          reasoningMode: 'off',
          maxTokens: ctx.capability!.max_output_tokens,
          temperature: 0.1,
          onTextDelta: (delta) => ctx.onTextDelta?.(delta),
          onFailover: (ev) => {
            ctx.onTextDelta?.('', { reset: true });
            ctx.onEvent({ type: 'backend_failover', ...ev });
          },
        },
        ctx.signal,
      );
      totalModelCalls += 1;
      lastModel = synth.model;
      totalPromptTokens += synth.usage.promptTokens;
      totalCompletionTokens += synth.usage.completionTokens;
      totalCachedTokens += synth.usage.cachedTokens;
      totalReasoningTokens += synth.usage.reasoningTokens;
      ctx.onUsageUpdate?.({
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        cachedTokens: totalCachedTokens,
        reasoningTokens: totalReasoningTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
        modelCalls: totalModelCalls,
        model: lastModel,
        isLocal: ctx.backend?.isLocal,
      });
      if (firstTtftMs === undefined && synth.usage.ttftMs !== undefined) {
        firstTtftMs = synth.usage.ttftMs;
      }
      if (synth.usage.tokPerSec !== undefined) {
        lastTokPerSec = synth.usage.tokPerSec;
      }
      const synthLog = `[generic_agent] synth reason=${reason} model=${synth.model} prompt=${synth.usage.promptTokens} cached=${synth.usage.cachedTokens} completion=${synth.usage.completionTokens} reasoning=${synth.usage.reasoningTokens} finish=${synth.finishReason ?? 'unknown'} content_chars=${synth.content.trim().length}\n`;
      await appendRotatingLog(path.join(ctx.runDir, 'worker.log'), synthLog, 'utf8', {}, buildWorkerLogCallback(ctx));
      return synth.content;
    };

    for (let turn = 1; turn <= maxTurns; turn++) {
      if (session) {
        const preTurnBudget = session.checkBeforeTurn(Date.now() - start);
        if (!preTurnBudget.allowed) {
          emitSanitizedSessionEvent('budget_exceeded', {
            turn,
            stopReason: preTurnBudget.stopReason ?? 'turn_limit_reached',
          });
          persistCheckpoint();
          throw new PolicyViolationError(
            'budget_exhausted',
            preTurnBudget.reason ?? `Agent execution budget exceeded (${preTurnBudget.stopReason ?? 'limit_reached'})`,
          );
        }
      }
      turnsExecuted = turn;
      const isForcedFinalTurn = Boolean(openAiTools) && maxTurns >= 2 && turn === maxTurns;
      const isPenultimateToolTurn =
        Boolean(openAiTools) && maxTurns >= 2 && turn === maxTurns - 1 && !wrapUpHintInjected;
      if (isPenultimateToolTurn) {
        wrapUpHintInjected = true;
        messages.push({
          role: 'user',
          content:
            'You have 1 tool-call turn remaining before final synthesis. Stop exploratory research now and immediately invoke any required deliverable tool (e.g., office_create_docx / office_create_xlsx / office_create_pptx) or produce your final report from the information already gathered.',
        });
      }
      const foldResult = foldStaleToolMessages(messages);
      if (foldResult.foldedCount > 0) {
        messages.splice(0, messages.length, ...foldResult.messages);
        ctx.onEvent({
          type: 'context_tool_outputs_folded',
          turn,
          foldedCount: foldResult.foldedCount,
          savedChars: foldResult.savedChars,
        });
      }
      const turnTools = isForcedFinalTurn ? undefined : openAiTools;
      const turnReasoningMode = isForcedFinalTurn ? 'off' : ctx.capability.reasoning_mode;
      const backendStartedAt = Date.now();
      const backendSubjectId = stableMetricSubjectId('backend', ctx.backend.name);
      if (turn > 1) ctx.onTextDelta?.('', { reset: true });
      const resp = await ctx.backend.chatCompletion(
        {
          model: ctx.capability.model_id,
          messages,
          tools: turnTools,
          toolChoice: turnTools ? 'auto' : undefined,
          reasoningMode: turnReasoningMode,
          thinkingBudget: turnReasoningMode === 'off' ? undefined : ctx.capability.thinking_budget,
          maxTokens: ctx.capability.max_output_tokens,
          temperature: 0.1,
          onTextDelta: (delta) => ctx.onTextDelta?.(delta),
          onFailover: (ev) => {
            ctx.onTextDelta?.('', { reset: true });
            ctx.onEvent({ type: 'backend_failover', ...ev });
          },
        },
        ctx.signal,
      ).then(
        (response) => {
          this.recordExecutionMetric(ctx.runId, 'backend', backendSubjectId, 'backend.request_count',
            Date.now() - backendStartedAt, 'backend.latency_ms', 'model_backend');
          return response;
        },
        (error: unknown) => {
          this.recordExecutionMetric(ctx.runId, 'backend', backendSubjectId, 'backend.request_count',
            Date.now() - backendStartedAt, 'backend.latency_ms', 'model_backend');
          throw error;
        },
      );

      totalModelCalls += 1;
      lastModel = resp.model;
      totalPromptTokens += resp.usage.promptTokens;
      totalCompletionTokens += resp.usage.completionTokens;
      totalCachedTokens += resp.usage.cachedTokens;
      totalReasoningTokens += resp.usage.reasoningTokens;
      ctx.onUsageUpdate?.({
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        cachedTokens: totalCachedTokens,
        reasoningTokens: totalReasoningTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
        modelCalls: totalModelCalls,
        model: lastModel,
        isLocal: ctx.backend?.isLocal,
      });
      if (firstTtftMs === undefined && resp.usage.ttftMs !== undefined) {
        firstTtftMs = resp.usage.ttftMs;
      }
      if (resp.usage.tokPerSec !== undefined) {
        lastTokPerSec = resp.usage.tokPerSec;
      }

      const logLine = `[generic_agent] turn=${turn}/${maxTurns} model=${resp.model} prompt=${resp.usage.promptTokens} cached=${resp.usage.cachedTokens} completion=${resp.usage.completionTokens} reasoning=${resp.usage.reasoningTokens} finish=${resp.finishReason ?? 'unknown'} tool_calls=${resp.toolCalls?.length ?? 0}${isForcedFinalTurn ? ' forced_synthesis=true' : ''}\n`;
      await appendRotatingLog(path.join(ctx.runDir, 'worker.log'), logLine, 'utf8', {}, buildWorkerLogCallback(ctx));

      if (session) {
        const turnTokens = (resp.usage.promptTokens ?? 0) + (resp.usage.completionTokens ?? 0);
        const postTurnBudget = session.recordTurnUsage(turnTokens, Date.now() - start);
        persistCheckpoint();
        if (!postTurnBudget.allowed) {
          emitSanitizedSessionEvent('budget_exceeded', {
            turn,
            tokens: turnTokens,
            stopReason: postTurnBudget.stopReason ?? 'token_limit_reached',
          });
          throw new PolicyViolationError(
            'budget_exhausted',
            postTurnBudget.reason ?? `Agent execution budget exceeded (${postTurnBudget.stopReason ?? 'token_limit_reached'})`,
          );
        }
      }

      if (!resp.toolCalls || resp.toolCalls.length === 0 || !turnTools) {
        finalContent = resp.content;
        if (!finalContent.trim() && resp.finishReason === 'length' && !outputTruncationRetried && turn < maxTurns) {
          outputTruncationRetried = true;
          messages.push({
            role: 'assistant',
            content: '(previous response truncated at output token limit before completing tool call)',
          });
          messages.push({
            role: 'user',
            content:
              'Your previous response was truncated at the output token limit and no tool call was executed. Retry now: if you intended to call a tool (such as propose_file_write), call it with a more compact, self-contained implementation so tool arguments stay well within the output token budget; otherwise give a concise final answer.',
          });
          continue;
        }
        if (
          !finalContent.trim() &&
          (resp.finishReason === 'length' ||
            Boolean(resp.reasoningContent) ||
            turnReasoningMode !== 'off')
        ) {
          finalContent = await runSynthesisCall(
            'empty_after_reasoning',
            'Your previous response contained no final text output (likely due to reasoning token exhaustion). Output your concise, complete final report directly now with no extra commentary.',
          );
        }
        break;
      }

      // Record assistant turn requesting tool calls
      ctx.onTextDelta?.('', { reset: true });
      messages.push({
        role: 'assistant',
        content: resp.content ? resp.content : null,
        tool_calls: resp.toolCalls,
      });

      for (let tcIdx = 0; tcIdx < resp.toolCalls.length; tcIdx++) {
        // P64.3: Execute consecutive same-turn delegate_subtask calls with bounded parallelism
        // (up to MAX_CONCURRENT_DELEGATIONS=4) while preserving strict budget, validation, and
        // deterministic tool-message ordering.
        if (ctx.delegation && resp.toolCalls[tcIdx]!.function.name === 'delegate_subtask') {
          let batchEnd = tcIdx + 1;
          while (batchEnd < resp.toolCalls.length && resp.toolCalls[batchEnd]!.function.name === 'delegate_subtask') {
            batchEnd += 1;
          }
          if (batchEnd - tcIdx >= 2) {
            interface PreparedDelegationItem {
              tc: (typeof resp.toolCalls)[number];
              callId: string;
              argParseError: string | null;
              immediateStatus?: 'denied' | 'failed';
              immediatePayload?: Record<string, unknown>;
              parsedArgs?: Record<string, unknown>;
              finalStatus?: 'succeeded' | 'denied' | 'failed';
              finalPayload?: Record<string, unknown>;
            }
            const batchItems: PreparedDelegationItem[] = [];
            const runnableIndices: number[] = [];

            for (let i = tcIdx; i < batchEnd; i++) {
              const itemTc = resp.toolCalls[i]!;
              totalToolCalls += 1;
              const itemCallId = itemTc.id || `call_${turn}_${totalToolCalls}`;
              if (session) {
                const toolBudget = session.beginToolCall(itemCallId, itemTc.function.name, Date.now() - start);
                persistCheckpoint();
                if (!toolBudget.allowed) {
                  emitSanitizedSessionEvent('budget_exceeded', {
                    turn,
                    tool: itemTc.function.name,
                    stopReason: toolBudget.stopReason ?? 'tool_call_limit_reached',
                  });
                  throw new PolicyViolationError(
                    'budget_exhausted',
                    toolBudget.reason ?? `Agent tool call budget exceeded (${toolBudget.stopReason ?? 'tool_call_limit_reached'})`,
                  );
                }
                emitSanitizedSessionEvent('tool_call_state_changed', {
                  turn,
                  callId: itemCallId,
                  tool: itemTc.function.name,
                  idempotency: toolBudget.idempotency,
                }, 'waiting_tool');
              }

              let itemArgs: Record<string, unknown> = {};
              let itemParseError: string | null = null;
              try {
                const raw = itemTc.function.arguments?.trim() || '{}';
                const parsed = JSON.parse(raw) as unknown;
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                  itemParseError = 'Tool arguments must be a JSON object.';
                } else {
                  itemArgs = parsed as Record<string, unknown>;
                }
              } catch (err) {
                itemParseError = `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`;
              }

              if (itemParseError) {
                batchItems.push({ tc: itemTc, callId: itemCallId, argParseError: itemParseError });
                continue;
              }
              if (delegationsUsedInRun >= MAX_DELEGATIONS_PER_RUN) {
                batchItems.push({
                  tc: itemTc,
                  callId: itemCallId,
                  argParseError: null,
                  immediateStatus: 'denied',
                  immediatePayload: {
                    ok: false,
                    decision: 'denied',
                    errorCode: 'delegation_limit_reached',
                    errorMessage: `Per-run delegation limit (${MAX_DELEGATIONS_PER_RUN}) reached.`,
                  },
                });
                continue;
              }
              if (ctx.delegationSubagentsOnly && !hasValidSubagentTargetArgs(itemArgs, ctx.delegationCandidates)) {
                batchItems.push({
                  tc: itemTc,
                  callId: itemCallId,
                  argParseError: null,
                  immediateStatus: 'denied',
                  immediatePayload: {
                    ok: false,
                    decision: 'denied',
                    errorCode: 'delegation_not_allowed',
                    errorMessage: 'Provide agent_id from allowed candidates, instance_id, or agent_spec.',
                  },
                });
                continue;
              }
              delegationsUsedInRun += 1;
              const idx = batchItems.length;
              batchItems.push({ tc: itemTc, callId: itemCallId, argParseError: null, parsedArgs: itemArgs });
              runnableIndices.push(idx);
            }

            if (runnableIndices.length > 0) {
              const batchStartMs = Date.now();
              const concurrency = Math.min(MAX_CONCURRENT_DELEGATIONS, runnableIndices.length);
              if (runnableIndices.length >= 2) {
                ctx.onEvent({
                  type: 'delegation_parallel_batch_start',
                  turn,
                  count: runnableIndices.length,
                  maxConcurrency: concurrency,
                });
              }
              let cursor = 0;
              const delegationHook = ctx.delegation;
              const worker = async () => {
                while (true) {
                  const pos = cursor;
                  cursor += 1;
                  if (pos >= runnableIndices.length) return;
                  const item = batchItems[runnableIndices[pos]!]!;
                  const args = item.parsedArgs!;
                  try {
                    const delRes = await delegationHook.delegateSubtask({
                      role: typeof args['role'] === 'string' ? args['role'] : undefined,
                      targetAgentId: typeof args['agent_id'] === 'string' ? args['agent_id'] : undefined,
                      ...(typeof args['instance_id'] === 'string' && args['instance_id'].trim()
                        ? { instanceId: args['instance_id'] }
                        : {}),
                      ...(args['agent_spec'] && typeof args['agent_spec'] === 'object' && !Array.isArray(args['agent_spec'])
                        ? { agentSpec: args['agent_spec'] as Record<string, unknown> }
                        : {}),
                      task: typeof args['task'] === 'string' ? args['task'] : '',
                      inputs:
                        args['inputs'] && typeof args['inputs'] === 'object' && !Array.isArray(args['inputs'])
                          ? (args['inputs'] as Record<string, unknown>)
                          : undefined,
                      waitSeconds: typeof args['wait_seconds'] === 'number' ? args['wait_seconds'] : 30,
                    });
                    item.finalPayload = delRes as unknown as Record<string, unknown>;
                    item.finalStatus = delRes.ok ? 'succeeded' : delRes.decision === 'approved' ? 'failed' : 'denied';
                  } catch (err) {
                    item.finalPayload = {
                      ok: false,
                      decision: 'denied',
                      errorCode: 'delegation_error',
                      errorMessage: err instanceof Error ? err.message : String(err),
                    };
                    item.finalStatus = 'failed';
                  }
                }
              };
              await Promise.all(Array.from({ length: concurrency }, () => worker()));
              if (runnableIndices.length >= 2) {
                const succeeded = runnableIndices.filter((i) => batchItems[i]!.finalStatus === 'succeeded').length;
                ctx.onEvent({
                  type: 'delegation_parallel_batch_end',
                  turn,
                  count: runnableIndices.length,
                  succeeded,
                  failedOrDenied: runnableIndices.length - succeeded,
                  durationMs: Date.now() - batchStartMs,
                });
              }
            }

            for (const item of batchItems) {
              if (item.argParseError) {
                session?.finishToolCall(item.callId, 'failed', Buffer.byteLength(item.argParseError, 'utf8'), Date.now() - start);
                messages.push({
                  role: 'tool',
                  tool_call_id: item.tc.id,
                  name: item.tc.function.name,
                  content: item.argParseError,
                });
                continue;
              }
              const payload = item.immediatePayload ?? item.finalPayload ?? { ok: false, error: 'Missing delegation result' };
              const status = item.immediateStatus ?? item.finalStatus ?? 'failed';
              const resultStr = JSON.stringify(summarizeDelegationResultForTool(payload));
              session?.finishToolCall(item.callId, status, Buffer.byteLength(resultStr, 'utf8'), Date.now() - start);
              ctx.onEvent({
                type: 'collaboration_tool_result',
                turn,
                tool: item.tc.function.name,
                status,
              });
              messages.push({
                role: 'tool',
                tool_call_id: item.tc.id,
                name: item.tc.function.name,
                content: resultStr,
              });
            }
            persistCheckpoint();
            tcIdx = batchEnd - 1;
            continue;
          }
        }

        const tc = resp.toolCalls[tcIdx]!;
        totalToolCalls += 1;
        const callId = tc.id || `call_${turn}_${totalToolCalls}`;
        if (session) {
          const toolBudget = session.beginToolCall(callId, tc.function.name, Date.now() - start);
          persistCheckpoint();
          if (!toolBudget.allowed) {
            emitSanitizedSessionEvent('budget_exceeded', {
              turn,
              tool: tc.function.name,
              stopReason: toolBudget.stopReason ?? 'tool_call_limit_reached',
            });
            throw new PolicyViolationError(
              'budget_exhausted',
              toolBudget.reason ?? `Agent tool call budget exceeded (${toolBudget.stopReason ?? 'tool_call_limit_reached'})`,
            );
          }
          emitSanitizedSessionEvent('tool_call_state_changed', {
            turn,
            callId,
            tool: tc.function.name,
            idempotency: toolBudget.idempotency,
          }, 'waiting_tool');
        }
        const isWorkspaceTool = workspaceToolSet.has(tc.function.name);
        const isCollaborationTool = collaborationToolSet.has(tc.function.name);
        const resolved = mcpToolMap.get(tc.function.name);
        if (!isWorkspaceTool && !isCollaborationTool && (!resolved || !ctx.mcpPool)) {
          const errText = `Unauthorized or unknown tool '${tc.function.name}'. Only call declared tools.`;
          session?.finishToolCall(callId, 'denied', Buffer.byteLength(errText, 'utf8'), Date.now() - start);
          persistCheckpoint();
          ctx.onEvent({
            type: 'mcp_tool_denied',
            turn,
            tool: tc.function.name,
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: errText,
          });
          continue;
        }

        let parsedArgs: Record<string, unknown> = {};
        let argParseError: string | null = null;
        try {
          const raw = tc.function.arguments?.trim() || '{}';
          const parsed = JSON.parse(raw) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            argParseError = 'Tool arguments must be a JSON object.';
          } else {
            parsedArgs = parsed as Record<string, unknown>;
          }
        } catch (err) {
          argParseError = `Invalid JSON tool arguments: ${err instanceof Error ? err.message : String(err)}`;
        }

        if (argParseError) {
          session?.finishToolCall(callId, 'failed', Buffer.byteLength(argParseError, 'utf8'), Date.now() - start);
          persistCheckpoint();
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: argParseError,
          });
          continue;
        }

        if (isCollaborationTool) {
          let resultPayload: Record<string, unknown>;
          let toolStatus: 'succeeded' | 'denied' | 'failed' = 'succeeded';
          if (tc.function.name === 'blackboard_read' && ctx.blackboard) {
            const board = ctx.blackboard.read();
            resultPayload = board
              ? { ok: true, blackboard: board }
              : { ok: false, error: 'Blackboard unavailable for this run.' };
            if (!board) toolStatus = 'failed';
          } else if (tc.function.name === 'blackboard_patch' && ctx.blackboard) {
            const expectedVersion = Number(parsedArgs['expected_version']);
            const entries =
              parsedArgs['entries'] && typeof parsedArgs['entries'] === 'object' && !Array.isArray(parsedArgs['entries'])
                ? (parsedArgs['entries'] as Record<string, unknown>)
                : {};
            const patchRes = ctx.blackboard.patch(expectedVersion, entries);
            resultPayload = patchRes as unknown as Record<string, unknown>;
            if (!patchRes.ok) toolStatus = patchRes.code === 'namespace_forbidden' ? 'denied' : 'failed';
          } else if (tc.function.name === 'propose_file_write' && ctx.delegation?.proposeFileWrite) {
            if (delegationsUsedInRun >= MAX_DELEGATIONS_PER_RUN) {
              toolStatus = 'denied';
              resultPayload = {
                ok: false,
                decision: 'denied',
                errorCode: 'delegation_limit_reached',
                errorMessage: `Per-run delegation limit (${MAX_DELEGATIONS_PER_RUN}) reached.`,
              };
            } else {
              const delRes = await ctx.delegation.proposeFileWrite({
                path: typeof parsedArgs['path'] === 'string' ? parsedArgs['path'] : '',
                content: typeof parsedArgs['content'] === 'string' ? parsedArgs['content'] : '',
                brief: typeof parsedArgs['brief'] === 'string' ? parsedArgs['brief'] : '',
              });
              resultPayload = delRes as unknown as Record<string, unknown>;
              if (!delRes.ok) toolStatus = 'denied';
              if (delRes.ok) delegationsUsedInRun += 1;
            }
          } else if (tc.function.name === 'delegate_subtask' && ctx.delegation) {
            if (delegationsUsedInRun >= MAX_DELEGATIONS_PER_RUN) {
              toolStatus = 'denied';
              resultPayload = {
                ok: false,
                decision: 'denied',
                errorCode: 'delegation_limit_reached',
                errorMessage: `Per-run delegation limit (${MAX_DELEGATIONS_PER_RUN}) reached.`,
              };
            } else if (ctx.delegationSubagentsOnly && !hasValidSubagentTargetArgs(parsedArgs, ctx.delegationCandidates)) {
              toolStatus = 'denied';
              resultPayload = {
                ok: false,
                decision: 'denied',
                errorCode: 'delegation_not_allowed',
                errorMessage: 'Provide agent_id from allowed candidates, instance_id, or agent_spec.',
              };
            } else {
              delegationsUsedInRun += 1;
              const delRes = await ctx.delegation.delegateSubtask({
                role: typeof parsedArgs['role'] === 'string' ? parsedArgs['role'] : undefined,
                targetAgentId: typeof parsedArgs['agent_id'] === 'string' ? parsedArgs['agent_id'] : undefined,
                ...(typeof parsedArgs['instance_id'] === 'string' && parsedArgs['instance_id'].trim()
                  ? { instanceId: parsedArgs['instance_id'] }
                  : {}),
                ...(parsedArgs['agent_spec'] && typeof parsedArgs['agent_spec'] === 'object' && !Array.isArray(parsedArgs['agent_spec'])
                  ? { agentSpec: parsedArgs['agent_spec'] as Record<string, unknown> }
                  : {}),
                task: typeof parsedArgs['task'] === 'string' ? parsedArgs['task'] : '',
                inputs:
                  parsedArgs['inputs'] && typeof parsedArgs['inputs'] === 'object' && !Array.isArray(parsedArgs['inputs'])
                    ? (parsedArgs['inputs'] as Record<string, unknown>)
                    : undefined,
                waitSeconds: typeof parsedArgs['wait_seconds'] === 'number' ? parsedArgs['wait_seconds'] : 30,
              });
              resultPayload = delRes as unknown as Record<string, unknown>;
              if (!delRes.ok) toolStatus = delRes.decision === 'approved' ? 'failed' : 'denied';
            }
          } else if (tc.function.name === 'invoke_workflow' && ctx.workflowInvocation) {
            if (workflowInvocationsUsedInRun >= MAX_WORKFLOW_INVOCATIONS_PER_RUN) {
              toolStatus = 'denied';
              resultPayload = {
                ok: false,
                decision: 'denied',
                errorCode: 'workflow_invocation_limit_reached',
                errorMessage: `Per-run workflow invocation limit (${MAX_WORKFLOW_INVOCATIONS_PER_RUN}) reached.`,
              };
            } else {
              workflowInvocationsUsedInRun += 1;
              const wfRes = await ctx.workflowInvocation.invokeWorkflow({
                workflowId: typeof parsedArgs['workflow_id'] === 'string' ? parsedArgs['workflow_id'].trim() : '',
                inputs:
                  parsedArgs['inputs'] && typeof parsedArgs['inputs'] === 'object' && !Array.isArray(parsedArgs['inputs'])
                    ? (parsedArgs['inputs'] as Record<string, unknown>)
                    : undefined,
                waitSeconds: typeof parsedArgs['wait_seconds'] === 'number' ? parsedArgs['wait_seconds'] : 25,
              });
              resultPayload = wfRes as unknown as Record<string, unknown>;
              if (!wfRes.ok) toolStatus = wfRes.decision === 'approved' ? 'failed' : 'denied';
            }
          } else if (tc.function.name === 'get_workflow_run' && ctx.workflowInvocation) {
            const wfRunId = typeof parsedArgs['run_id'] === 'string' ? parsedArgs['run_id'].trim() : '';
            const statusRes = await ctx.workflowInvocation.getWorkflowRun(wfRunId);
            resultPayload = statusRes as unknown as Record<string, unknown>;
            if (!statusRes.ok) toolStatus = 'failed';
          } else if (tc.function.name === 'consult_ops_assistant' && ctx.opsConsult) {
            if (opsConsultUsedInRun >= MAX_OPS_CONSULT_PER_RUN) {
              toolStatus = 'denied';
              resultPayload = {
                ok: false,
                errorCode: 'ops_consult_limit_reached',
                errorMessage: `Per-run ops consult limit (${MAX_OPS_CONSULT_PER_RUN}) reached.`,
              };
            } else {
              opsConsultUsedInRun += 1;
              const consultRes = await ctx.opsConsult.consultOpsAssistant({
                question: typeof parsedArgs['question'] === 'string' ? parsedArgs['question'] : '',
              });
              resultPayload = consultRes as unknown as Record<string, unknown>;
              if (!consultRes.ok) toolStatus = 'failed';
            }
          } else if (ctx.opsQuery && isOpsQueryToolName(tc.function.name)) {
            try {
              resultPayload = await executeOpsQueryToolCall(tc.function.name, parsedArgs, ctx.opsQuery);
            } catch (err) {
              toolStatus = 'failed';
              resultPayload = {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          } else {
            toolStatus = 'denied';
            resultPayload = { ok: false, error: `Unsupported collaboration tool '${tc.function.name}'.` };
          }
          const serializedPayload = JSON.stringify(
            tc.function.name === 'delegate_subtask'
              ? summarizeDelegationResultForTool(resultPayload)
              : resultPayload,
          );
          // Ops query results may embed local diagnostics; scrub any registered
          // secret material before feeding the payload back into the LLM loop.
          const resultStr = isOpsQueryToolName(tc.function.name)
            ? redactSensitiveText(serializedPayload)
            : serializedPayload;
          session?.finishToolCall(callId, toolStatus, Buffer.byteLength(resultStr, 'utf8'), Date.now() - start);
          persistCheckpoint();
          ctx.onEvent({
            type: 'collaboration_tool_result',
            turn,
            tool: tc.function.name,
            status: toolStatus,
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: resultStr,
          });
          continue;
        }

        if (isWorkspaceTool) {
          const isReadOnlyWsTool = READ_ONLY_WORKSPACE_TOOLS.has(tc.function.name);
          if (isReadOnlyWsTool) {
            const wsFailures = wsConsecutiveFailures.get(tc.function.name) ?? 0;
            if (wsFailures >= MCP_CONSECUTIVE_FAILURE_LIMIT) {
              const wsCircuitMsg = `Read-only tool '${tc.function.name}' tripped its per-run circuit breaker after ${wsFailures} consecutive failures. Stop retrying it and proceed with your deliverable tool or final report.`;
              session?.finishToolCall(callId, 'denied', Buffer.byteLength(wsCircuitMsg, 'utf8'), Date.now() - start);
              persistCheckpoint();
              ctx.onEvent({
                type: 'workspace_tool_circuit_open',
                turn,
                tool: tc.function.name,
                failures: wsFailures,
              });
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: tc.function.name,
                content: wsCircuitMsg,
              });
              continue;
            }

            const wsDedupKey = `${tc.function.name}:${canonicalizeJsonForKey(parsedArgs)}`;
            if (wsReadSeenKeys.has(wsDedupKey)) {
              const wsDedupMsg = `Identical '${tc.function.name}' call already executed earlier in this run. Reuse the previous result above and do NOT repeat unchanged queries — proceed directly to your deliverable tool (e.g. office_create_docx) or final report.`;
              session?.finishToolCall(callId, 'succeeded', Buffer.byteLength(wsDedupMsg, 'utf8'), Date.now() - start);
              persistCheckpoint();
              await appendRotatingLog(
                path.join(ctx.runDir, 'worker.log'),
                `[workspace_tool] tool=${tc.function.name} deduped=true\n`,
                'utf8', {}, buildWorkerLogCallback(ctx));
              ctx.onEvent({
                type: 'workspace_tool_deduped',
                turn,
                tool: tc.function.name,
              });
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: tc.function.name,
                content: wsDedupMsg,
              });
              continue;
            }

            if (readOnlyWsCallsExecuted >= maxReadOnlyWsCallsPerRun) {
              const wsCapMsg = `Read-only exploration limit reached (${maxReadOnlyWsCallsPerRun} calls). Stop searching now and immediately invoke any required deliverable tool (e.g. office_create_docx / office_create_xlsx / office_create_pptx) or output your final report from the context already gathered.`;
              session?.finishToolCall(callId, 'denied', Buffer.byteLength(wsCapMsg, 'utf8'), Date.now() - start);
              persistCheckpoint();
              await appendRotatingLog(
                path.join(ctx.runDir, 'worker.log'),
                `[workspace_tool] tool=${tc.function.name} limit_reached=true limit=${maxReadOnlyWsCallsPerRun}\n`,
                'utf8', {}, buildWorkerLogCallback(ctx));
              ctx.onEvent({
                type: 'workspace_tool_limit_reached',
                turn,
                tool: tc.function.name,
                limit: maxReadOnlyWsCallsPerRun,
              });
              messages.push({
                role: 'tool',
                tool_call_id: tc.id,
                name: tc.function.name,
                content: wsCapMsg,
              });
              continue;
            }
            readOnlyWsCallsExecuted += 1;
            wsReadSeenKeys.add(wsDedupKey);
          }

          ctx.onEvent({
            type: 'workspace_tool_call_start',
            turn,
            tool: tc.function.name,
          });
          const wsRes = await executeWorkspaceTool(tc.function.name, parsedArgs, {
            role: ctx.role,
            workspace: ctx.workspace,
            stateStore: this.stateStore,
            runId: ctx.runId,
            signal: ctx.signal,
          });
          if (isReadOnlyWsTool) {
            if (wsRes.ok) {
              wsConsecutiveFailures.set(tc.function.name, 0);
            } else {
              wsConsecutiveFailures.set(tc.function.name, (wsConsecutiveFailures.get(tc.function.name) ?? 0) + 1);
            }
          }
          if (session) {
            const wsBudget = session.finishToolCall(
              callId,
              wsRes.ok ? 'succeeded' : 'failed',
              Buffer.byteLength(wsRes.text, 'utf8'),
              Date.now() - start,
            );
            persistCheckpoint();
            emitSanitizedSessionEvent('tool_call_state_changed', {
              turn,
              callId,
              tool: tc.function.name,
              ok: wsRes.ok,
            }, 'running');
            if (!wsBudget.allowed) {
              emitSanitizedSessionEvent('budget_exceeded', {
                turn,
                tool: tc.function.name,
                stopReason: wsBudget.stopReason ?? 'output_size_limit_reached',
              });
              throw new PolicyViolationError(
                'budget_exhausted',
                wsBudget.reason ?? 'Agent output size budget exceeded',
              );
            }
          }
          this.recordExecutionMetric(
            ctx.runId, 'tool', stableMetricSubjectId('workspace_tool', tc.function.name),
            'tool.invocation_count', wsRes.durationMs, 'tool.execution_ms', 'tool_executor',
          );
          if (wsRes.ok && (tc.function.name === 'edit' || tc.function.name === 'write')) {
            hasMutatedWorkspace = true;
            wsReadSeenKeys.clear();
          }
          if (wsRes.artifact) {
            extraArtifacts.push(wsRes.artifact);
          }
          await appendRotatingLog(
            path.join(ctx.runDir, 'worker.log'),
            `[workspace_tool] tool=${tc.function.name} ok=${wsRes.ok} ms=${wsRes.durationMs}\n`,
            'utf8', {}, buildWorkerLogCallback(ctx));
          ctx.onEvent({
            type: 'workspace_tool_call_end',
            turn,
            tool: tc.function.name,
            ok: wsRes.ok,
            durationMs: wsRes.durationMs,
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: wsRes.text,
          });
          continue;
        }

        const mcpTarget = resolved!;
        const mcpToolKey = `${mcpTarget.serverId}/${mcpTarget.toolName}`;
        const failuresSoFar = mcpConsecutiveFailures.get(mcpToolKey) ?? 0;
        if (failuresSoFar >= MCP_CONSECUTIVE_FAILURE_LIMIT) {
          const circuitMsg = `MCP tool '${mcpToolKey}' tripped its per-run circuit breaker after ${failuresSoFar} consecutive failures. Do not retry it again; proceed using another tool or finalize your report with what you have.`;
          session?.finishToolCall(callId, 'denied', Buffer.byteLength(circuitMsg, 'utf8'), Date.now() - start);
          persistCheckpoint();
          ctx.onEvent({
            type: 'mcp_tool_circuit_open',
            turn,
            server: mcpTarget.serverId,
            tool: mcpTarget.toolName,
            failures: failuresSoFar,
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: circuitMsg,
          });
          continue;
        }

        if (mcpCallsExecuted >= maxMcpCallsPerRun) {
          const capMsg = `Per-run MCP call ceiling reached (${maxMcpCallsPerRun} calls). External MCP calls are paused for the rest of this run; use already-gathered outputs and any required local deliverable tool (e.g., office_create_docx) to finish.`;
          session?.finishToolCall(callId, 'denied', Buffer.byteLength(capMsg, 'utf8'), Date.now() - start);
          persistCheckpoint();
          ctx.onEvent({
            type: 'mcp_tool_limit_reached',
            turn,
            server: mcpTarget.serverId,
            tool: mcpTarget.toolName,
            limit: maxMcpCallsPerRun,
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: capMsg,
          });
          continue;
        }

        const dedupKey = `${mcpToolKey}:${canonicalizeJsonForKey(parsedArgs)}`;
        const cachedOutput = mcpCallCache.get(dedupKey);
        if (cachedOutput !== undefined) {
          const dedupMsg = `[Cached result from identical '${mcpToolKey}' call earlier in this run — do not repeat unchanged queries.]\n${cachedOutput}`;
          session?.finishToolCall(callId, 'succeeded', Buffer.byteLength(dedupMsg, 'utf8'), Date.now() - start);
          persistCheckpoint();
          ctx.onEvent({
            type: 'mcp_tool_deduped',
            turn,
            server: mcpTarget.serverId,
            tool: mcpTarget.toolName,
          });
          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.function.name,
            content: dedupMsg,
          });
          continue;
        }

        mcpCallsExecuted += 1;
        ctx.onEvent({
          type: 'mcp_tool_call_start',
          turn,
          server: mcpTarget.serverId,
          tool: mcpTarget.toolName,
        });

        const remainingMs = Math.max(1000, ctx.timeoutMs - (Date.now() - start));
        const mcpToolSubjectId = stableMetricSubjectId('mcp_tool', `${mcpTarget.serverId}:${mcpTarget.toolName}`);
        const mcpCallStartedAt = Date.now();
        const callRes = await ctx.mcpPool!.callTool(
          mcpTarget.serverId,
          mcpTarget.toolName,
          parsedArgs,
          {
            timeoutMs: remainingMs,
            signal: ctx.signal,
          },
        ).catch((error: unknown) => {
          this.recordExecutionMetric(
            ctx.runId, 'tool', mcpToolSubjectId,
            'tool.invocation_count', Date.now() - mcpCallStartedAt, 'tool.execution_ms', 'tool_executor',
          );
          mcpConsecutiveFailures.set(mcpToolKey, (mcpConsecutiveFailures.get(mcpToolKey) ?? 0) + 1);
          session?.finishToolCall(callId, 'unknown_outcome', 0, Date.now() - start);
          persistCheckpoint();
          throw error;
        });
        this.recordExecutionMetric(
          ctx.runId, 'tool', mcpToolSubjectId,
          'tool.invocation_count', callRes.durationMs, 'tool.execution_ms', 'tool_executor',
        );
        if (callRes.ok) {
          mcpConsecutiveFailures.set(mcpToolKey, 0);
          if (!callRes.images || callRes.images.length === 0) {
            mcpCallCache.set(dedupKey, callRes.text);
          }
        } else {
          mcpConsecutiveFailures.set(mcpToolKey, (mcpConsecutiveFailures.get(mcpToolKey) ?? 0) + 1);
        }

        let toolOutputText = callRes.text;
        if (session) {
          const mcpBudget = session.finishToolCall(
            callId,
            callRes.ok ? 'succeeded' : 'failed',
            Buffer.byteLength(toolOutputText, 'utf8'),
            Date.now() - start,
          );
          persistCheckpoint();
          emitSanitizedSessionEvent('tool_call_state_changed', {
            turn,
            callId,
            tool: tc.function.name,
            ok: callRes.ok,
          }, 'running');
          if (!mcpBudget.allowed) {
            emitSanitizedSessionEvent('budget_exceeded', {
              turn,
              tool: tc.function.name,
              stopReason: mcpBudget.stopReason ?? 'output_size_limit_reached',
            });
            throw new PolicyViolationError(
              'budget_exhausted',
              mcpBudget.reason ?? 'Agent output size budget exceeded',
            );
          }
        }
        // Persist returned images (e.g. Blender viewport screenshots) as run artifacts
        if (callRes.images && callRes.images.length > 0) {
          const savedNames: string[] = [];
          for (const img of callRes.images) {
            imageCounter += 1;
            const ext = EXT_BY_IMAGE_MIME[img.mimeType.toLowerCase()] ?? '.png';
            const artName = `mcp-${mcpTarget.serverId}-${imageCounter}${ext}`;
            const buf = Buffer.from(img.dataBase64, 'base64');
            const saved = await this.stateStore.writeArtifact(
              ctx.runId,
              artName,
              buf,
              img.mimeType,
            );
            extraArtifacts.push(saved);
            savedNames.push(saved.name);
          }
          toolOutputText += `\nSaved image artifact(s): ${savedNames.join(', ')}`;
        }

        await appendRotatingLog(
          path.join(ctx.runDir, 'worker.log'),
          `[mcp_tool] server=${mcpTarget.serverId} tool=${mcpTarget.toolName} ok=${callRes.ok} ms=${callRes.durationMs}\n`,
          'utf8', {}, buildWorkerLogCallback(ctx));
        ctx.onEvent({
          type: 'mcp_tool_call_end',
          turn,
          server: mcpTarget.serverId,
          tool: mcpTarget.toolName,
          ok: callRes.ok,
          durationMs: callRes.durationMs,
        });

        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: toolOutputText,
        });
      }

      // Mid-run pacing nudge for isolated_worktree writer roles:
      // Prevent spending almost the entire turn budget on read-only exploration with zero edits.
      if (
        ctx.role.write_access === 'isolated_worktree' &&
        !hasMutatedWorkspace &&
        !writerPacingNudgeSent &&
        maxTurns >= 6 &&
        turn >= Math.max(3, Math.floor(maxTurns * 0.4)) &&
        turn < maxTurns - 1
      ) {
        writerPacingNudgeSent = true;
        ctx.onEvent({
          type: 'writer_pacing_nudge',
          turn,
          maxTurns,
        });
        await appendRotatingLog(
          path.join(ctx.runDir, 'worker.log'),
          `[generic_agent] pacing_nudge turn=${turn}/${maxTurns} reason=no_edits_yet\n`,
          'utf8', {}, buildWorkerLogCallback(ctx));
        messages.push({
          role: 'user',
          content: `[Pacing Reminder] You have already used ${turn}/${maxTurns} turns on read-only inspection without modifying any files yet. Stop broad reading now and apply your surgical code changes with the edit/write tool on your next turn.`,
        });
      }

      // Before entering the final turn (where tools are disabled), explicitly instruct synthesis
      if (maxTurns >= 2 && turn === maxTurns - 1) {
        messages.push({
          role: 'user',
          content:
            'You have reached the tool-call turn limit. Do NOT call any more tools. Synthesize your final report now based on all gathered tool outputs.',
        });
      }

      // Fallback for maxTurns === 1 when the only turn requested tool calls
      if (turn === maxTurns) {
        finalContent = await runSynthesisCall(
          'max_turns_reached',
          'You have reached the maximum tool-call turns. Synthesize your final report now based on all gathered tool outputs.',
        );
      }
    }

    if (session && finalContent.trim()) {
      const outBudget = session.recordOutputBytes(
        Buffer.byteLength(finalContent, 'utf8'),
        Date.now() - start,
      );
      persistCheckpoint();
      if (!outBudget.allowed) {
        emitSanitizedSessionEvent('budget_exceeded', {
          stopReason: outBudget.stopReason ?? 'output_size_limit_reached',
        });
        throw new PolicyViolationError(
          'budget_exhausted',
          outBudget.reason ?? 'Agent final output size budget exceeded',
        );
      }
    }

    const reportArtifact = await this.stateStore.writeArtifact(
      ctx.runId,
      'report.md',
      finalContent.trim() || EMPTY_ASSISTANT_RESPONSE_PLACEHOLDER,
      'text/markdown; charset=utf-8',
    );

    if (!finalContent.trim()) {
      ctx.onEvent({
        type: 'generic_agent_empty_response',
        model: lastModel,
        turns: turnsExecuted,
        toolCalls: totalToolCalls,
      });
      throw new Error(
        `Worker returned empty assistant response after ${turnsExecuted} turn(s) (possible reasoning token exhaustion or max_turns limit)`,
      );
    }

    const cacheHitRatio =
      totalPromptTokens > 0
        ? Number((totalCachedTokens / totalPromptTokens).toFixed(4))
        : 0;

    const metrics: TaskMetrics = {
      runtimeMs: Date.now() - start,
      turns: turnsExecuted,
      toolCalls: totalToolCalls,
      modelCalls: totalModelCalls,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      cachedTokens: totalCachedTokens,
      reasoningTokens: totalReasoningTokens,
      cacheHitRatio,
      ttftMs: firstTtftMs,
      tokPerSec: lastTokPerSec,
    };

    ctx.onEvent({
      type: 'generic_agent_end',
      model: lastModel,
      turns: turnsExecuted,
      toolCalls: totalToolCalls,
      cacheHitRatio,
      completionTokens: totalCompletionTokens,
    });

    return {
      rawText: finalContent,
      artifacts: [reportArtifact, ...extraArtifacts],
      metrics,
      sandboxed: true,
      sandboxType: options.fallbackFrom
        ? 'fallback_generic_agent_workspace_scoped'
        : workspaceToolDefs.length > 0
          ? 'in_process_workspace_scoped_no_shell'
          : resolvedMcpTools.length > 0
            ? 'in_process_mcp_allowlist_no_shell'
            : 'in_process_no_shell_local_only',
    };
  }
}
