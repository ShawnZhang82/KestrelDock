import type { OpsDeploymentAuthorization } from '../adapters/ops-deployment-tools.js';
import type { OpsQueryRuntimeHook, OpsToolRuntime } from './ops-types.js';
import type {
  AgentExecutionCheckpointRecord,
  AgentRuntimeSessionHook,
  PersistedAgentLocalPlanRecord,
  PersistedRecoveryPlanRecord,
  PersistedTaskContractRecord,
  PersistedVerificationResultRecord,
} from './execution-fabric-hook.js';

export type TaskStatus =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'validating'
  | 'retry_wait'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export const TERMINAL_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
]);

export type PressureLevel = 'normal' | 'warn' | 'critical';
export type ReasoningMode = 'off' | 'low' | 'medium' | 'high';
export type DataPolicy = 'local_only' | 'cloud_allowed';
export type WriteAccess = 'none' | 'artifacts_only' | 'workspace_direct' | 'isolated_worktree';
export type PermissionTier = 'read' | 'write' | 'execute' | 'deploy' | 'admin';
export type SandboxProfile =
  | 'readonly_local_only'
  | 'workspace_test_no_net'
  | 'worktree_rw_no_net';

export type WorkerAdapterName =
  | 'pi_worker'
  | 'cli_worker'
  | 'generic_agent'
  | 'tool_worker'
  | 'hybrid_two_stage';

export type StructuredOutputMode = 'extract_markdown' | 'direct_json';

// ============================================================================
// Layer 1: InferenceBackend
// ============================================================================

export interface BackendCapabilities {
  continuous_batching: boolean | 'slot_based';
  prefix_cache: 'paged_ssd' | 'apc_vram' | 'slot_ram' | 'none';
  dynamic_lora: boolean;
  native_grammar: boolean;
}

export type BackendKeyStrategy = 'round_robin' | 'failover';

export interface BackendApiKeyEntry {
  id: string;
  label?: string;
  api_key: string;
  api_key_env?: string;
  enabled: boolean;
  rpm_limit?: number;
}

export interface BackendCompatOptions {
  /** Whether to send `chat_template_kwargs` (defaults to false for remote openai_compat). */
  send_chat_template_kwargs?: boolean;
  /** Whether to send `response_format` when jsonSchema is requested (defaults to true). */
  send_response_format?: boolean;
}

export interface BackendModelEntry {
  id: string;
  label?: string;
  enabled: boolean;
  priority: number;
  supports_tools?: boolean;
  max_context_tokens?: number;
  max_output_tokens?: number;
}

export interface BackendProbeConfig {
  enabled: boolean;
  interval_seconds: number;
  skip_if_recently_used_sec: number;
  check_tool_calling: boolean;
  timeout_ms: number;
}

export interface BackendConfig {
  driver: 'omlx_openai' | 'vllm_openai' | 'sglang_openai' | 'llamacpp_openai' | 'openai_compat';
  base_url: string;
  health_check: string;
  api_key: string;
  api_key_env?: string;
  is_local: boolean;
  capabilities: BackendCapabilities;
  api_keys?: BackendApiKeyEntry[];
  key_strategy?: BackendKeyStrategy;
  compat?: BackendCompatOptions;
  models?: BackendModelEntry[];
  probe?: BackendProbeConfig;
}

export type ModelProbeStatus =
  | 'healthy'
  | 'rate_limited'
  | 'auth_error'
  | 'quota_exhausted'
  | 'unavailable'
  | 'timeout'
  | 'disabled'
  | 'untested';

export type ReadinessVerificationSource = 'active_probe' | 'passive_traffic' | 'endpoint_only' | 'none';
export type ModelVerificationState = 'verified' | 'unverified' | 'failed';
export type NodeControlLayerState = 'ready' | 'degraded' | 'offline' | 'incompatible' | 'disabled';
export type ToolReadinessLayerState = 'verified' | 'degraded' | 'unavailable' | 'busy' | 'unknown';
export type WorkerInferenceLayerState = 'verified' | 'reachable_unverified' | 'degraded' | 'unavailable' | 'not_required';

export interface NodeReadinessLayersV1 {
  node: {
    state: NodeControlLayerState;
    reason_code: string;
    checked_at: string;
  };
  tool: {
    state: ToolReadinessLayerState;
    reason_code: string;
    sandbox_provider: string | null;
    verified_at: string | null;
    source: ReadinessVerificationSource;
    latency_ms: number | null;
  };
  worker: {
    state: WorkerInferenceLayerState;
    reason_code: string;
    verified_count: number;
    unverified_count: number;
    unavailable_count: number;
    verified_at: string | null;
    source: ReadinessVerificationSource;
  };
}

export interface ModelHealthSnapshot {
  backend: string;
  model_id: string;
  enabled: boolean;
  status: ModelProbeStatus;
  latency_ms: number | null;
  supports_tools: boolean | null;
  last_checked_at: string | null;
  last_success_at: string | null;
  consecutive_failures: number;
  cooldown_until: string | null;
  circuit_state: 'closed' | 'open' | 'half_open';
  error: string | null;
  /** P29.3: Timestamp of last inference output verified via active nonce probe or passive real traffic. */
  verified_at?: string | null;
  /** P29.3: How inference verification was established. */
  verification_source?: 'active_probe' | 'passive_traffic' | 'none';
  /** P29.3: Explicit model inference verification state. */
  verification_state?: ModelVerificationState;
}

export interface KeyHealthSnapshot {
  backend: string;
  key_id: string;
  label: string;
  enabled: boolean;
  status: 'healthy' | 'cooldown' | 'auth_failed' | 'disabled';
  cooldown_until: string | null;
  consecutive_failures: number;
  last_used_at: string | null;
  last_error: string | null;
}

export interface BackendFailoverEvent {
  from_backend: string;
  from_model: string;
  from_key_id?: string;
  to_backend: string;
  to_model: string;
  to_key_id?: string;
  reason: string;
  http_status?: number;
  elapsed_ms: number;
}

export interface CloudRolePolicy {
  allow_cloud_for_builtin_roles: boolean;
  role_policy_overrides: Record<string, DataPolicy>;
}

export interface BackendHealth {
  ok: boolean;
  backend: string;
  driver: string;
  baseUrl: string;
  latencyMs: number;
  models: string[];
  error?: string;
}

export type ChatMessageContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatMessageContentPart[] | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ChatToolDefinition[];
  toolChoice?: 'auto' | 'none';
  reasoningMode?: ReasoningMode;
  thinkingBudget?: number;
  maxTokens?: number;
  temperature?: number;
  jsonSchema?: Record<string, unknown>;
  adapterId?: string | null;
  /** Internal override supplied by ResilientBackendRouter when rotating keys in a pool. */
  apiKeyOverride?: string;
  /** P58.1b: Optional live token-level text delta callback (enables SSE streaming when supported). */
  onTextDelta?: (delta: string) => void;
  /** Internal compatibility flags supplied by backend config or router. */
  compatOverride?: BackendCompatOptions;
  /** Optional hook invoked whenever the router fails over to another key or model. */
  onFailover?: (event: BackendFailoverEvent) => void;
}

export interface InferenceUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  ttftMs?: number;
  tokPerSec?: number;
}

export interface ChatCompletionResponse {
  content: string;
  reasoningContent?: string;
  toolCalls?: ChatToolCall[];
  finishReason: string | null;
  model: string;
  usage: InferenceUsage;
}

export interface InferenceBackend {
  readonly name: string;
  readonly driver: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly isLocal: boolean;
  readonly capabilities: BackendCapabilities;
  healthCheck(signal?: AbortSignal): Promise<BackendHealth>;
  chatCompletion(
    request: ChatCompletionRequest,
    signal?: AbortSignal,
  ): Promise<ChatCompletionResponse>;
}

// ============================================================================
// Layer 2: Logical Capability Bindings
// ============================================================================

export interface AdapterSpec {
  id: string;
  checkpoint?: string;
  path?: string;
  sha256?: string;
}

export interface CapabilityFallbackTarget {
  backend: string;
  model_id: string;
  reasoning_mode?: ReasoningMode;
  thinking_budget?: number;
  max_context_tokens?: number;
  max_output_tokens?: number;
}

export interface CapabilityBinding {
  capability: string;
  backend: string;
  model_id: string;
  quant?: string;
  adapter: AdapterSpec | null;
  reasoning_mode: ReasoningMode;
  thinking_budget?: number;
  max_context_tokens: number;
  max_output_tokens: number;
  supports_vision?: boolean;
  fallbacks?: CapabilityFallbackTarget[];
}

// ============================================================================
// Layer 3: PlatformProvider (Sandbox, Workspace, ResourceMonitor)
// ============================================================================

export interface SandboxWrapOptions {
  profile: SandboxProfile;
  workdir: string;
  runDir: string;
  allowLoopbackPort?: number;
  /** Additional per-run loopback ports (e.g. MCP bridge endpoint) permitted alongside allowLoopbackPort. */
  allowLoopbackPorts?: number[];
  /** P51.4: Per-run host Unix domain socket mounted into Linux `--unshare-net` bwrap for MCP bridge IPC. */
  mcpBridgeSocketPath?: string;
  /** P51.4: Per-run host Unix domain socket mounted into Linux `--unshare-net` bwrap for inference loopback bridging. */
  inferenceBridgeSocketPath?: string;
  /** Optional host Unix domain socket path for a constrained local-inference broker (Linux bwrap --unshare-net). */
  inferenceBrokerSocketPath?: string;
  env?: Record<string, string>;
}

export interface SandboxWrappedCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  sandboxed: boolean;
  sandboxType: string;
  cleanup?: () => Promise<void>;
}

export interface SandboxProvider {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  wrapCommand(
    command: string,
    args: string[],
    options: SandboxWrapOptions,
  ): Promise<SandboxWrappedCommand>;
}

export interface WorkspacePrepareOptions {
  runId: string;
  sourcePath: string;
  writeAccess: WriteAccess;
  baseRevision?: string;
  workspacesDir: string;
  /** Explicitly carry the source worktree's tracked diff into an isolated worktree. */
  snapshotDirtyWorktree?: boolean;
  /** Explicit allowlist of untracked regular files to include in the snapshot. */
  snapshotUntrackedPaths?: string[];
}

export interface PreparedWorkspace {
  workdir: string;
  sourcePath: string;
  baseRevision: string;
  isDirty: boolean;
  isIsolatedWorktree: boolean;
  worktreePath?: string;
  cleanup: () => Promise<void>;
}

export interface WorkspaceProvider {
  readonly name: string;
  prepare(options: WorkspacePrepareOptions): Promise<PreparedWorkspace>;
  cleanupStaleWorktree(worktreePath: string, sourceRepoPath?: string): Promise<void>;
}

export interface ResourceSnapshot {
  pressureLevel: PressureLevel;
  timestamp: string;
  memoryUsedRatio?: number;
  freeBytes?: number;
  totalBytes?: number;
  detail?: string;
}

export interface ResourceMonitor {
  readonly name: string;
  sample(): Promise<ResourceSnapshot>;
}

export interface PlatformProvider {
  readonly os: string;
  readonly sandbox: SandboxProvider;
  readonly workspace: WorkspaceProvider;
  readonly resources: ResourceMonitor;
}

// ============================================================================
// Roles & Requests
// ============================================================================

export interface PipelineStep {
  tool: string;
  args?: Record<string, unknown>;
}

export type McpTransportType = 'stdio' | 'streamable_http';
export type McpNetworkPolicy = 'local_only' | 'allow_egress';
export type WorkerNetworkScope = 'local_only' | 'any';
export type WorkerSelectionReason =
  | 'task_constraint'
  | 'agent_preference'
  | 'role_default'
  | 'group_default'
  | 'role_legacy'
  | 'network_scope_fallback'
  | 'role_available_fallback';

export interface ResolvedWorkerSelection {
  /** Canonical worker reference: 'builtin:<adapter>' or external worker ID (e.g. 'kimi_code'). */
  workerRef: string;
  adapterName: WorkerAdapterName;
  /** External worker ID when adapterName === 'cli_worker', else undefined. */
  workerId?: string;
  effectiveNetworkPolicy: McpNetworkPolicy;
  selectionReason: WorkerSelectionReason;
}
export type WorkerPromptMode = 'arg' | 'stdin';
export type WorkerOutputMode = 'text' | 'claude_json' | 'codex_jsonl';
export type ExternalWorkerProtocol = 'cli' | 'acp';

export type BuiltinAdapterReadinessState = 'ready' | 'degraded_fallback' | 'unavailable';

export type ExternalWorkerReadinessState =
  | 'ready'
  | 'disabled'
  | 'binary_missing'
  | 'env_missing'
  | 'auth_missing'
  | 'auth_failed'
  | 'quota_exceeded';

export interface NodeRoleWorkerReadiness {
  worker_ref: string;
  adapter: WorkerAdapterName;
  worker_id: string | null;
  state: 'ready' | 'busy' | 'disabled' | 'unavailable' | 'unknown';
  reason_code: string;
  backend: string | null;
  model_id: string | null;
  effective_network_policy: McpNetworkPolicy | null;
  requires_backend: boolean;
  /** P29.1: Execution/inference verification level for ranking verified workers over unverified endpoints. */
  verification_state?: 'verified' | 'reachable_unverified' | 'degraded' | 'unavailable';
}

export interface ExternalWorkerAuthCheckConfig {
  /** Preferred standard ACP (Agent Client Protocol) stdio server args (e.g. ["acp"]). Runs zero-token initialize + session/new JSON-RPC probe. */
  acp_args?: string[];
  /** Optional timeout in milliseconds for ACP handshake probe (default 5000, max 15000). */
  acp_timeout_ms?: number;
  /** Any of these environment variables being non-empty satisfies L2 auth check. */
  env_any?: string[];
  /** Any of these files (supports leading ~/ home expansion) existing and non-empty satisfies L2 auth check. */
  files_any?: string[];
  /** Optional read-only CLI args (e.g. ["auth", "status"]) invoked with bounded timeout; exit code 0 satisfies L2 auth check. */
  status_command?: string[];
  /** Cache TTL for L2 auth check results in milliseconds (default 300000 = 5m, max 900000 = 15m). */
  cache_ttl_ms?: number;
  /** Safe human-readable remediation hint (never contains secrets). */
  auth_hint?: string;
}

export interface ExternalWorkerAcpProbeResult {
  ok: boolean;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  defaultModel?: string;
  availableModels?: string[];
  authRequired?: boolean;
  authHint?: string;
  error?: string;
  latencyMs: number;
}

export interface ExternalWorkerCircuitState {
  state: 'auth_failed' | 'quota_exceeded';
  reason: string;
  trippedAtMs: number;
  expiresAtMs: number;
}

export type ExternalWorkerInferenceMode = 'kdk_backend' | 'local_backend' | 'self_managed_cloud';
export type EffectiveExternalWorkerInferenceMode = ExternalWorkerInferenceMode | 'unclassified_legacy';

export interface ExternalWorkerInferenceProfile {
  mode: EffectiveExternalWorkerInferenceMode;
  backend: string | null;
  model_id: string | null;
  requires_backend: boolean;
}

export type ExternalWorkerCapability = 'code_edit' | 'file_write' | 'shell' | 'acp' | 'general';

export interface ExternalWorkerConfig {
  id: string;
  title: string;
  enabled: boolean;
  description?: string;
  command: string;
  args: string[];
  /** P25.6: Execution protocol: legacy headless CLI args/stdin ('cli', default) or persistent ACP stdio JSON-RPC ('acp'). */
  protocol?: ExternalWorkerProtocol;
  prompt_mode: WorkerPromptMode;
  output_mode: WorkerOutputMode;
  /** P62.2: Declarative capability tags used by dynamic file-write channels & capability-based routing. */
  capabilities?: ExternalWorkerCapability[];
  env?: Record<string, string>;
  auth_check?: ExternalWorkerAuthCheckConfig;
  inference_mode?: ExternalWorkerInferenceMode;
  backend?: string;
  model_id?: string;
  /** P25.3: Opt-in routing of compatible external CLIs (OPENAI_BASE_URL / ANTHROPIC_BASE_URL) through the node per-run loopbackProxy. */
  use_node_backend_proxy?: boolean;
  network_policy: McpNetworkPolicy;
  use_os_sandbox: boolean;
  fallback_to_builtin: boolean;
  fallback_on_error: boolean;
  timeout_seconds: number;
}

export interface McpDiscoveredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP tool annotations.readOnlyHint when explicitly declared by the MCP server. */
  readOnlyHint?: boolean;
}

export interface McpServerConfig {
  id: string;
  enabled: boolean;
  transport: McpTransportType;
  description?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  network_policy: McpNetworkPolicy;
  max_concurrency: number;
  tool_timeout_seconds: number;
  idle_ttl_seconds: number;
  cached_tools?: McpDiscoveredTool[];
  last_tested_at?: string;
}

export interface RoleMcpToolBinding {
  server: string;
  allow: string[];
}

export interface ResolvedMcpTool {
  qualifiedName: string;
  serverId: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP tool annotations.readOnlyHint when explicitly declared by the MCP server. */
  readOnlyHint?: boolean;
}

export interface McpToolCallResult {
  ok: boolean;
  text: string;
  isError?: boolean;
  images?: Array<{ mimeType: string; dataBase64: string }>;
  durationMs: number;
}

export interface McpToolExecutor {
  assertRoleBindingsAllowed(role: RoleDefinition): void;
  resolveToolsForRole(role: RoleDefinition, signal?: AbortSignal): Promise<ResolvedMcpTool[]>;
  callTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpToolCallResult>;
}

export type RoleSource = 'builtin' | 'user' | 'user_override';

export interface RoleGroupDefinition {
  id: string;
  title: string;
  description: string;
  enabled: boolean;
  source: RoleSource;
  default_adapter?: WorkerAdapterName;
  default_allowed_workers?: string[];
  default_worker?: string;
  default_capability?: string | null;
  default_sandbox_profile?: SandboxProfile;
}

export type RoleSkillSource = 'role' | 'builtin_shared' | 'user_shared' | 'project';

export interface RoleSkillContent {
  path: string;
  content: string;
  id?: string;
  name?: string;
  description?: string;
  version?: string;
  ref?: string;
  source?: RoleSkillSource;
  sha256?: string;
  estimated_tokens?: number;
  required_tools?: string[];
  optional_mcp_servers?: string[];
  tags?: string[];
}

export interface SkillCatalogEntry {
  id: string;
  name: string;
  description: string;
  version: string;
  ref: string;
  source: 'builtin_shared' | 'user_shared';
  sha256: string;
  estimated_tokens: number;
  required_tools: string[];
  optional_mcp_servers: string[];
  tags: string[];
  path: string;
}

export interface RoleDefinition {
  id: string;       // Canonical ID: "<group>/<name>"
  group: string;
  name: string;
  description: string;
  source: RoleSource;
  groupEnabled: boolean;
  enabled: boolean;
  adapter: WorkerAdapterName;
  worker_id?: string;
  /** P20: Explicit or normalized allowlist of worker refs permitted for this role. */
  allowed_workers?: string[];
  /** P20: Default worker ref from allowed_workers when no task/agent override is given. */
  default_worker?: string;
  capability: string | null;
  data_policy: DataPolicy;
  pre_pipeline: PipelineStep[];
  post_pipeline: PipelineStep[];
  tool_command_profile?: string;
  on_failure_adapter?: WorkerAdapterName;
  soul: string;
  soulContent: string;
  skill_mode: 'explicit_only';
  skills: string[];
  skillContents: RoleSkillContent[];
  tools: string[];
  mcp_tools: RoleMcpToolBinding[];
  /** Role baseline sandbox; overridden only when an Agent explicitly selects permission_profile. */
  sandbox_profile: SandboxProfile;
  /** Role baseline write mode (also drives CLI ACP plan/auto); overridden by explicit permission_profile except preserved isolated_worktree. */
  write_access: WriteAccess;
  /** Role baseline permission tier (fallback when Agent permission_profile is null); omitted legacy roles resolve to read. */
  permission_tier?: PermissionTier;
  /** P28.3: Optional declarative zero-model degradation plan (overrides name-suffix heuristic). */
  fallback_plan?: {
    id: string;
    fulfillment: TaskFulfillment;
  };
  allow_nested_subagents: boolean;
  idempotent: boolean;
  max_retries: number;
  /** Trusted role-level queue priority (-10..10); higher values dispatch sooner. */
  queue_priority?: number;
  /** Per-node active task limit; null/undefined uses only global worker slots. */
  max_concurrent_tasks?: number | null;
  timeout_seconds: number;
  max_turns: number;
  result_schema: string;
  configHash: string;
}

export type WorkMode = 'session' | 'project';
export type ProjectMode = 'managed' | 'attached';

export interface ProjectRecord {
  id: string;
  title: string;
  description: string;
  mode: ProjectMode;
  root_path: string;
  node_id: string;
  /** Authenticated owning tenant; absent on legacy/platform-owned projects. */
  tenant_id?: string | null;
  archived: boolean;
  created_at: string;
  last_active_at: string;
}

export interface AgentRoutingRequirementsRequest {
  task_class: string;
  required_tools?: string[];
  required_mcp_tools?: string[];
  backend?: string;
  model_id?: string;
  min_context_tokens?: number;
  allow_partial?: boolean;
  verify?: boolean;
}

export interface InlineImageInput {
  name: string;
  mime_type: string;
  data_base64: string;
}

export interface DispatchRequest {
  role: string;
  task: string;
  agent_id?: string;
  agent_version?: string;
  agent_requirements?: AgentRoutingRequirementsRequest;
  /** Internal normalized routing result; callers cannot set this via request validation. */
  agent_route_status?: 'exact' | 'partial' | 'pinned';
  task_difficulty?: 'low' | 'medium' | 'high';
  project?: string;
  target_node?: string;
  /** P50.3: Explicit remote-node target agent ID; requires an explicit remote target_node and peer callable exposure. */
  remote_target_agent_id?: string;
  inputs?: {
    workspace?: string;
    base_revision?: string;
    paths?: string[];
    inline_images?: InlineImageInput[];
    tool?: string;
    tool_args?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  };
  constraints?: {
    max_findings?: number;
    focus?: string;
    notes?: string;
    worker?: string;
    network_scope?: WorkerNetworkScope;
  };
  timeout_seconds?: number;
  wait_seconds?: number;
  batch_id?: string;
  task_contract?: Record<string, unknown>;
  reasoning_mode?: ReasoningMode;
}

// ============================================================================
// Multi-Node Compute Federation & Remote Gateway
// ============================================================================

export type NodeTrustZone = 'private_lan' | 'public_cloud';

export type NodeDeploymentTransportConfig =
  | { provider: 'kdk_agent'; control_channel_id: string }
  | { provider: 'ssh'; host: string; port: number; username: string };

export interface NodeOpsSshConfig {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  identity_file: string;
  known_hosts_file?: string;
}

export interface ComputeNodeConfig {
  id: string;
  title: string;
  enabled: boolean;
  url: string;
  token?: string;
  readonly_only: boolean;
  allow_remote_shell?: boolean;
  ops_ssh?: NodeOpsSshConfig;
  trust_zone: NodeTrustZone;
  allow_private_http: boolean;
  priority: number;
  tags: string[];
  default_workspace?: string;
  timeout_seconds: number;
  description?: string;
  /** Explicit Hub-administered deployment transport; absent means not deployable over a transport. */
  deployment_transport?: NodeDeploymentTransportConfig;
}

export interface NodeDeviceInfo {
  hostname: string;
  platform: string;
  arch: string;
  os_release: string;
  cpu_model: string;
  cpu_cores: number;
  memory_total_gb: number;
  gpu_hint: string;
  device_fingerprint: string;
  detected_profile: string;
}

export interface NodeStorageCapacity {
  state: 'ok' | 'unavailable';
  total_bytes: number | null;
  available_bytes: number | null;
  used_percent: number | null;
  pressure_level: 'normal' | 'warning' | 'cleanup' | 'emergency' | null;
  sampled_at: string | null;
}

export type ResourceMetricConfidence = 'measured' | 'derived' | 'partial' | 'unavailable';

/** Logical owner of a metric; not an authorization boundary. */
export type MetricSubjectKind =
  | 'task' | 'agent' | 'workflow' | 'workflow_node' | 'worker'
  | 'tool' | 'node' | 'queue' | 'backend' | 'artifact';

/** Canonical units. Durations are milliseconds unless explicitly seconds. */
export type MetricUnit =
  | 'count' | 'bytes' | 'milliseconds' | 'seconds' | 'tokens'
  | 'tokens_per_second' | 'bytes_per_second' | 'percent' | 'ratio'
  | 'cores' | 'load_average' | 'load_per_core';

export type MetricKind = 'counter' | 'gauge';
export type MetricSource =
  | 'dispatcher' | 'scheduler' | 'worker_adapter' | 'tool_executor'
  | 'model_backend' | 'node_probe' | 'federation' | 'artifact_store';
export type MetricSampleConfidence = Exclude<ResourceMetricConfidence, 'unavailable'>;
export type MetricAttribution = 'direct' | 'derived' | 'aggregate';
export type MetricAggregation = 'sum' | 'last' | 'avg' | 'max';

export interface MetricDefinition {
  subjectKind: MetricSubjectKind;
  kind: MetricKind;
  unit: MetricUnit;
  aggregation: MetricAggregation;
  description: string;
}

export interface MetricSampleContext {
  nodeId?: string;
  runId?: string;
  traceId?: string;
  parentRunId?: string;
  workflowId?: string;
  workflowNodeId?: string;
  agentId?: string;
  roleId?: string;
  backendId?: string;
  toolId?: string;
}

/** Versioned, source-attributed numeric observation. Missing measurements are omitted, never zero-filled. */
export interface MetricSampleV1 {
  schemaVersion: 1;
  name: string;
  kind: MetricKind;
  value: number;
  unit: MetricUnit;
  subject: { kind: MetricSubjectKind; id: string };
  sampledAt: string;
  source: MetricSource;
  confidence: MetricSampleConfidence;
  attribution: MetricAttribution;
  freshnessTtlMs?: number;
  context?: MetricSampleContext;
}

export interface NodeResourceProfile {
  schema_version: 1;
  state: 'ok' | 'partial';
  sampled_at: string;
  freshness_ttl_ms: number;
  platform: {
    os: string;
    release: string;
    architecture: string;
    hostname: string;
  };
  cpu: {
    model: string | null;
    logical_cores: number | null;
    load_average_1m: number | null;
    load_average_5m: number | null;
    load_average_15m: number | null;
    load_average_1m_per_core: number | null;
    utilization_percent?: number | null;
  };
  memory: {
    total_bytes: number | null;
    free_bytes: number | null;
    available_bytes?: number | null;
    used_bytes: number | null;
    used_percent: number | null;
  };
  disk: NodeStorageCapacity | null;
  gpu: {
    state: 'detected' | 'not_detected' | 'unknown';
    hint: string | null;
    backend_ready: boolean;
    runtime_metrics_state: 'unavailable';
    vram_total_bytes: null;
    vram_free_bytes: null;
    utilization_percent: null;
  };
  workers: {
    active_model: number;
    active_tool: number;
    queued_total: number;
    queued_model: number;
    queued_tool: number;
    model_limit: number;
    tool_limit: number;
    queue_limit: number;
  };
  confidence: {
    platform: ResourceMetricConfidence;
    cpu: ResourceMetricConfidence;
    memory: ResourceMetricConfidence;
    disk: ResourceMetricConfidence;
    gpu: ResourceMetricConfidence;
    workers: ResourceMetricConfidence;
  };
}

export interface NodeWorkerHealthProfile {
  schema_version: 1;
  sampled_at: string;
  state: 'ready' | 'degraded' | 'unavailable';
  reason_code: string;
  process: { state: 'running'; pid: number; uptime_seconds: number };
  backend_summary: {
    state: 'ready' | 'degraded' | 'unavailable' | 'not_required';
    configured: number;
    ready: number;
    unavailable: number;
    /** P24.1: Health computed strictly over backends bound by enabled roles. */
    active_state?: 'ready' | 'degraded' | 'unavailable' | 'not_required';
    bound_configured?: number;
    bound_ready?: number;
    bound_unavailable?: number;
  };
  backends: Array<{ name: string; state: 'ready' | 'unavailable'; latency_ms: number | null }>;
  worker_slots: {
    model: { active: number; limit: number; available: number; state: 'ready' | 'saturated' | 'unavailable' };
    tool: { active: number; limit: number; available: number; state: 'ready' | 'saturated' | 'unavailable' };
    queue: { queued: number; limit: number; available: number; state: 'ready' | 'saturated' };
  };
  role_readiness: Array<{
    role_id: string;
    capability: string | null;
    backend: string | null;
    state: 'ready' | 'busy' | 'disabled' | 'unavailable' | 'unknown';
    reason_code: string;
    /** P20.3: Optional role worker allowlist & default worker reference. */
    allowed_workers?: string[];
    default_worker?: string;
    /** P27.1: Independently evaluated authorized execution targets. */
    workers?: NodeRoleWorkerReadiness[];
  }>;
  /** P25.1: Optional built-in adapter runtime readiness (native pi vs generic_agent fallback). */
  builtin_adapters?: {
    pi_worker?: {
      state: BuiltinAdapterReadinessState;
      available: boolean;
      fallback_enabled: boolean;
      resolved_path?: string | null;
    };
  };
  /** P20.3 / P25.2: Optional registered external CLI workers, layered L1/L2 readiness states, and network policies. */
  external_workers?: Array<{
    id: string;
    enabled: boolean;
    available: boolean;
    network_policy: McpNetworkPolicy;
    state?: ExternalWorkerReadinessState;
    auth_hint?: string;
    use_node_backend_proxy?: boolean;
    inference_mode?: EffectiveExternalWorkerInferenceMode;
    backend?: string | null;
    model_id?: string | null;
    execution_verified_at?: string;
    execution_verification_source?: 'active_probe' | 'passive_traffic';
    execution_verification_state?: 'verified' | 'reachable_unverified' | 'unavailable';
  }>;
  /** P29.1: Explicit three-tier health readiness summary (Node Ready / Tool Ready / Worker Ready). */
  readiness_layers?: NodeReadinessLayersV1;
}

export interface NodeDeploymentRuntimeInfo {
  managed: boolean;
  install_root?: string | null;
  active_release?: string | null;
  pending_release?: string | null;
  previous_release?: string | null;
  last_switch_status?: 'none' | 'pending' | 'promoted' | 'rolled_back';
  last_switch_reason?: string | null;
  last_switch_at?: string | null;
}

export interface NodeFederationInfo {
  node_id: string;
  profile: string;
  version: string;
  /** Full 40-char git commit of the running build, when available from build-info.json. */
  git_commit?: string | null;
  device?: NodeDeviceInfo;
  pressure_level: PressureLevel;
  active_model_workers: number;
  effective_model_limit: number;
  active_tool_workers: number;
  max_tool_workers: number;
  queued_jobs: number;
  max_queue_size: number;
  backends_ok: boolean;
  capabilities: string[];
  enabled_roles: string[];
  readonly_roles: string[];
  timestamp: string;
  /** Optional during rolling upgrades; absence means legacy protocol range v1. */
  protocol?: import('./edition-profile.js').ProtocolVersionRange;
  /** Product feature declaration only; never an authorization or capability grant. */
  edition_profile?: import('./edition-profile.js').EditionProfile;
  /** Optional for compatibility with peers running older KestrelDock versions. */
  storage_capacity?: NodeStorageCapacity;
  /** Versioned dynamic resource telemetry; optional for older peers. */
  resource_profile?: NodeResourceProfile;
  /** Versioned worker/backend readiness telemetry; optional for older peers. */
  worker_health?: NodeWorkerHealthProfile;
  /** P50.2: Lightweight Agent directory digest announcement (no private agent list). */
  agent_directory_summary?: { count: number; callable_count: number; digest: string };
  /** Canonical capability snapshot; optional for peers that predate P13.7.8. */
  capability_snapshot?: import('./node-capabilities.js').NodeCapabilitySnapshotV1;
  /** Managed release runtime telemetry (active-release.json); optional for older/unmanaged peers. */
  deployment_runtime?: NodeDeploymentRuntimeInfo;
}

// ============================================================================
// Frozen Prefix (L1 / L2 / L3)
// ============================================================================

export interface FrozenPrefixPrompt {
  systemPrompt: string; // L1 Role-frozen layer (zero run_id / timestamps)
  userPrompt: string;   // L2 Snapshot layer + L3 Dynamic task layer
  l1Hash: string;
  l2Hash: string;
}

// ============================================================================
// Layer 4: WorkerAdapter
// ============================================================================

export interface BackendRouterHook {
  syncConfiguration(params: {
    backends: Map<string, InferenceBackend>;
    backendConfigs: Record<string, BackendConfig>;
    capabilityBindings: Record<string, CapabilityBinding>;
  }): void;
  getKeyHealthSnapshots(backendFilter?: string): KeyHealthSnapshot[];
  getModelHealthSnapshots(backendFilter?: string): ModelHealthSnapshot[];
  isCapabilityPoolReady(capabilityName: string, dataPolicy: DataPolicy): boolean;
  createRoutedBackend(params: {
    capabilityName: string;
    dataPolicy: DataPolicy;
    networkScope?: 'local_only' | 'any';
    onFailover?: (event: BackendFailoverEvent) => void;
  }): InferenceBackend;
}

export interface ModelProberHook {
  probeModel(
    backendName: string,
    modelId: string,
    options?: { checkTools?: boolean; timeoutMs?: number; force?: boolean },
  ): Promise<ModelHealthSnapshot>;
  probeBackendModels(
    backendName: string,
    options?: { modelIds?: string[]; force?: boolean; checkTools?: boolean; concurrency?: number },
  ): Promise<{
    backend: string;
    probed: number;
    skipped_recent: number;
    skipped_disabled: number;
    results: ModelHealthSnapshot[];
  }>;
  startBackgroundLoop(tickMs?: number): void;
  stop(): void;
}

export interface LoopbackModelProxyHook {
  registerRunSession(params: {
    runId: string;
    routedBackend: InferenceBackend;
    defaultModelId: string;
    defaultReasoningMode?: ReasoningMode;
    defaultMaxOutputTokens?: number;
    signal?: AbortSignal;
    onFailover?: (event: BackendFailoverEvent) => void;
  }): Promise<{
    baseUrl: string;
    apiKey: string;
    port: number;
    release: () => void;
  }>;
  close(): Promise<void>;
}

export interface BlackboardRuntimeHook {
  read(): {
    version: number;
    data: Record<string, unknown>;
    updatedAt: string;
    lastWriterStageId?: string | null;
  } | null;
  patch(
    expectedVersion: number,
    entries: Record<string, unknown>,
  ): {
    ok: boolean;
    code?: string;
    message?: string;
    blackboard?: {
      version: number;
      data: Record<string, unknown>;
      updatedAt: string;
      lastWriterStageId?: string | null;
    };
  };
}

export interface DelegationRuntimeHook {
  proposeFileWrite?(input: { path: string; content: string; brief: string }): Promise<{
    ok: boolean;
    decision: 'proposed' | 'denied';
    proposalId?: string;
    status?: string;
    errorCode?: string;
    errorMessage?: string;
  }>;
  delegateSubtask(input: {
    role?: string;
    targetAgentId?: string;
    instanceId?: string;
    agentSpec?: Record<string, unknown>;
    task: string;
    inputs?: Record<string, unknown>;
    waitSeconds?: number;
  }): Promise<{
    ok: boolean;
    decision: 'approved' | 'escalated' | 'denied' | 'proposed';
    proposalId?: string;
    instanceId?: string;
    runId?: string;
    status?: string;
    summary?: string | null;
    result?: Record<string, unknown> | null;
    errorCode?: string;
    errorMessage?: string;
  }>;
}

export interface OpsConsultRuntimeHook {
  consultOpsAssistant(input: { question: string }): Promise<{
    ok: boolean;
    status: string;
    answer: string;
    child_run_id?: string;
    errorCode?: string;
  }>;
}

export interface WorkflowInvocationRuntimeHook {
  readonly allowedWorkflows: readonly string[];
  invokeWorkflow(input: {
    workflowId: string;
    inputs?: Record<string, unknown>;
    waitSeconds?: number;
  }): Promise<{
    ok: boolean;
    decision: 'approved' | 'denied';
    run_id?: string;
    workflow_id?: string;
    status?: string;
    awaiting_approval_stage?: string | null;
    approval_context?: Record<string, unknown> | null;
    outputs?: Record<string, unknown> | null;
    summary?: string | null;
    errorCode?: string;
    errorMessage?: string;
  }>;
  getWorkflowRun(runId: string): Promise<{
    ok: boolean;
    run_id?: string;
    workflow_id?: string;
    status?: string;
    stages?: Record<string, { status: string; summary?: string | null }>;
    awaiting_approval_stage?: string | null;
    approval_context?: Record<string, unknown> | null;
    outputs?: Record<string, unknown> | null;
    errorCode?: string;
    errorMessage?: string;
  }>;
}

export interface WorkerExecutionContext {
  runId: string;
  role: RoleDefinition;
  request: DispatchRequest;
  workspace: PreparedWorkspace;
  runDir: string;
  artifactsDir: string;
  prePipelineArtifacts: ArtifactEntry[];
  prePipelineSummaryText: string;
  backend?: InferenceBackend;
  capability?: CapabilityBinding;
  extractorBackend?: InferenceBackend;
  extractorCapability?: CapabilityBinding;
  /** P22.4: Optional run-authenticated 127.0.0.1 loopback proxy for sandboxed CLI workers (pi_worker). */
  loopbackProxy?: LoopbackModelProxyHook;
  platform: PlatformProvider;
  structuredOutputMode: StructuredOutputMode;
  resultSchema?: Record<string, unknown>;
  toolCommandProfiles?: Record<
    string,
    { allow_auto_detect: boolean; commands: Record<string, string[]> }
  >;
  mcpPool?: McpToolExecutor;
  deploymentAuthorization?: OpsDeploymentAuthorization;
  /** P44: Per-task fleet-ops runtime backing the deterministic `ops_*` tools. */
  opsRuntime?: OpsToolRuntime;
  /** P44 Task 11: Read-only ops query hook; only wired for the `ops/operator` role. */
  opsQuery?: OpsQueryRuntimeHook;
  taskContract?: PersistedTaskContractRecord | null;
  agentRuntimeSession?: AgentRuntimeSessionHook;
  assembledContextText?: string;
  /** P20: Pre-queue resolved worker & network policy binding for this run. */
  resolvedWorker?: ResolvedWorkerSelection;
  /** P37.1: Optional Workflow Shared Blackboard CAS hook for parallel stage collaboration. */
  blackboard?: BlackboardRuntimeHook;
  /** P37.2: Optional bounded Supervisor delegation hook gated by P14.3 evaluateDelegation(). */
  delegation?: DelegationRuntimeHook;
  /** Daily-assistant subagent-only delegation mode and candidate list for delegate_subtask tool schema. */
  delegationSubagentsOnly?: boolean;
  delegationCandidates?: ReadonlyArray<{ id: string; role: string; description: string }>;
  /** P40.2: Optional allowlisted workflow invocation hook (only wired when Agent declares allowed_workflows). */
  workflowInvocation?: WorkflowInvocationRuntimeHook;
  /** Optional same-thread handoff to the ops-assistant specialist (wired only for general-assistant). */
  opsConsult?: OpsConsultRuntimeHook;
  timeoutMs: number;
  signal: AbortSignal;
  onPid: (pid: number, pgid: number) => void;
  onEvent: (event: Record<string, unknown>) => void;
  /** P58.1b: Optional live incremental assistant text emitter (pure in-memory stream bus). */
  onTextDelta?: (delta: string, options?: { reset?: boolean }) => void;
  /** P58.1b: Optional live cumulative token usage emitter for real-time cost/token display. */
  onUsageUpdate?: (usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    reasoningTokens?: number;
    totalTokens: number;
    modelCalls?: number;
    model?: string;
    isLocal?: boolean;
  }) => void;
}

export type TaskFulfillment = 'complete' | 'partial' | 'context_only';
export type TaskExecutionMode = 'primary' | 'degraded';

export interface TaskMetrics {
  /** Time spent waiting for a worker, in milliseconds. */
  queueMs?: number;
  /** Preparation, execution, validation and total durations, in milliseconds. */
  prepareMs?: number;
  runtimeMs?: number;
  validateMs?: number;
  totalMs?: number;
  turns?: number;
  toolCalls?: number;
  /** Token counts reported by the model/adapter; absent means unreported, not zero. */
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  /** Ratio in [0, 1], time-to-first-token in milliseconds, throughput in tokens/second. */
  cacheHitRatio?: number;
  ttftMs?: number;
  tokPerSec?: number;
  modelCalls?: number;
  /** Actual adapter that produced this output (differs from declared adapter when fallback occurs). */
  effectiveAdapter?: string;
  fallbackFrom?: string;
  fallbackReason?: string;
  /** Number of MCP tools exposed through the pi_worker loopback bridge, if used. */
  mcpBridgeTools?: number;
}

export interface ArtifactEntry {
  name: string;
  relativePath: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

export interface WorkerExecutionOutput {
  rawText: string;
  structuredResult?: Record<string, unknown>;
  artifacts: ArtifactEntry[];
  metrics: TaskMetrics;
  fulfillment?: TaskFulfillment;
  degradationReason?: string;
  fallbackPlanId?: string;
  sandboxed: boolean;
  sandboxType: string;
}

export interface WorkerAdapter {
  readonly name: WorkerAdapterName;
  readonly kind: 'model' | 'tool';
  execute(ctx: WorkerExecutionContext): Promise<WorkerExecutionOutput>;
}

// ============================================================================
// Task Persistence & Audit Records
// ============================================================================

export type TaskInitiator = 'local_api' | 'web_api' | 'mcp_client' | 'remote_mcp' | 'system';

/** Trusted, non-secret context used to correlate append-only task audit events. */
export interface TaskAuditContext {
  /** Stable distributed trace identifier shared by all descendants. */
  traceId: string;
  /** Per-request idempotency/correlation key; intentionally distinct from traceId. */
  correlationId: string;
  initiator: TaskInitiator;
  initiatorId: string | null;
  /** Stable tenant scope assigned by the authenticated Gateway; absent on legacy task records. */
  tenantId?: string | null;
  /** Trusted server-side flag set only by gateway auth for single-owner/operator OAuth principals. */
  platformOperator?: boolean;
  /** Cryptographically verified origin node ID from a signed federation principal assertion (never from raw forwarding headers). */
  trustedOriginNodeId?: string | null;
  /** P44.5: Propagated multi-hop federation via chain & hop count for loop protection. */
  federationVia?: string[];
  federationHop?: number;
  originNodeId: string | null;
  parentRunId: string | null;
  workflowId?: string | null;
  workflowNodeId?: string | null;
  /** P40.2: Trusted nesting depth and call stack for Agent <-> Workflow cycle & depth guards. */
  workflowNestingDepth?: number;
  workflowCallStack?: string[];
  agentId?: string | null;
  /** Chat thread scope linking runtime subagent instances and proposals to one conversation. */
  chatThreadId?: string | null;
  rawAssistantOutput?: boolean;
}

export type AgentWorkflowStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'partial';

export interface AgentWorkflowRecord {
  workflowId: string;
  batchId: string;
  /** Authenticated Gateway Tenant owner; null is reserved for legacy/platform workflows. */
  tenantId: string | null;
  status: AgentWorkflowStatus;
  specJson: string;
  resultJson: string | null;
  errorCode: string | null;
  maxParallel: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface AgentWorkflowEvent {
  id: number;
  workflowId: string;
  ts: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface RunAuditRecord {
  role: string;
  roleConfigHash: string;
  profileName: string;
  profileConfigHash: string;
  adapterName: WorkerAdapterName;
  resolvedWorkerRef?: string;
  resolvedWorkerId?: string | null;
  effectiveNetworkPolicy?: McpNetworkPolicy;
  workerSelectionReason?: WorkerSelectionReason;
  fulfillment?: TaskFulfillment;
  executionMode?: TaskExecutionMode;
  degradationReason?: string;
  fallbackPlanId?: string;
  capability: string | null;
  backendName: string | null;
  baseModelId: string | null;
  quant: string | null;
  adapterId: string | null;
  adapterCheckpoint: string | null;
  adapterSha256: string | null;
  reasoningMode: ReasoningMode | null;
  dataPolicy: DataPolicy;
  sandboxProfile: SandboxProfile;
  sandboxed: boolean;
  sandboxType: string;
  baseRevision: string;
  isDirty: boolean;
  l1PrefixHash: string | null;
}

export type ApprovalStatus = 'pending_approval' | 'approved' | 'rejected';

export interface TaskRecord {
  runId: string;
  batchId: string | null;
  role: string;
  status: TaskStatus;
  task: string;
  requestJson: string;
  affinityKey: string;
  priority: number;
  attempts: number;
  maxRetries: number;
  timeoutSeconds: number;
  pid: number | null;
  pgid: number | null;
  worktreePath: string | null;
  sourceWorkspace: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  summary: string | null;
  resultJson: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  auditJson: string | null;
  /** Present for new tasks; null for legacy rows created before audit-context migration. */
  auditContext?: TaskAuditContext | null;
  metricsJson: string | null;
  artifactsJson: string | null;
  approvalStatus: ApprovalStatus | null;
  approvalNote: string | null;
  approvedAt: string | null;
  reviewRunId: string | null;
  taskContract?: PersistedTaskContractRecord | null;
  agentCheckpoint?: AgentExecutionCheckpointRecord | null;
  agentPlan?: PersistedAgentLocalPlanRecord | null;
  verificationResult?: PersistedVerificationResultRecord | null;
  recoveryPlan?: PersistedRecoveryPlanRecord | null;
}
