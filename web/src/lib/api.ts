import { buildBundleImportBody } from '../features/workflows/workflow-model';
import type { OpsAutonomyConfig } from '../features/ops/ops-autonomy-model';
import { normalizeTeamRunSummaries, normalizeTeamRunSummary, normalizeOpenIncidentSummaries, normalizeReleaseCheckPayload, normalizeProjectSummaries, normalizeProjectSummary } from './domain-normalizers';
import { buildApiError, shouldReturnProbeBody } from './api-error';
export interface AuthSessionState {
  authenticated: boolean;
  mode: 'local' | 'remote';
  clientId?: string;
  tenantId?: string | null;
}

export interface OnboardingProviderPreset {
  id: string;
  label: string;
  isLocal: boolean;
  driver: string;
  baseUrl: string;
  healthCheck: string;
  apiKeyEnv: string;
  recommendedModels: string[];
  descriptionZh: string;
  descriptionEn: string;
}

export interface DetectedLocalRuntime {
  presetId: string;
  label: string;
  driver: string;
  baseUrl: string;
  models: string[];
  latencyMs: number;
}

export interface DetectedEnvKey {
  providerId: string;
  label: string;
  envVar: string;
  present: boolean;
}

export interface OnboardingStatusSnapshot {
  modelReady: boolean;
  modelStatus: 'ready' | 'no_backend' | 'profile_placeholder_unreachable' | 'no_binding';
  needsSetup: boolean;
  configuredBackendsCount: number;
  usableBackendsCount: number;
  boundCoreSlotsCount: number;
  activeDefaultBackend: string | null;
  activeDefaultModel: string | null;
  detectedLocalRuntimes: DetectedLocalRuntime[];
  detectedEnvKeys: DetectedEnvKey[];
  checklist: {
    modelReady: boolean;
    hasFirstChat: boolean;
    hasProject: boolean;
    hasMcpOrCustomAgent: boolean;
  };
  localNodeOnly: boolean;
  presets: OnboardingProviderPreset[];
}

export interface OnboardingQuickSetupRequest {
  provider?: string;
  name?: string;
  driver?: string;
  base_url?: string;
  health_check?: string;
  api_key?: string;
  api_key_env?: string;
  model_id?: string;
  is_local?: boolean;
  overwrite_existing_slots?: boolean;
}

export interface OnboardingQuickSetupResponse {
  ok: boolean;
  backendName?: string;
  modelId?: string;
  isLocal?: boolean;
  latencyMs?: number;
  discoveredModels?: string[];
  boundSlots?: string[];
  error?: string;
  errorCategory?: string;
  hintZh?: string;
  hintEn?: string;
}

export interface EnableKeylessWebSearchResponse {
  ok: boolean;
  serverId?: string;
  roleId?: string;
  agentId?: string;
  alreadyConfigured?: boolean;
  messageZh?: string;
  messageEn?: string;
  error?: string;
}

export interface StatusSnapshot {
  version?: string;
  profile?: string;
  pressure?: string;
  scheduler?: {
    activeModelWorkers?: number;
    effectiveModelLimit?: number;
    activeToolWorkers?: number;
    maxToolWorkers?: number;
    queuedTotal?: number;
  };
  backends?: Array<{ name: string; ok?: boolean; enabled?: boolean }>;
  sandbox?: string;
  readiness_layers?: NodeSummary['readiness_layers'];
}

export interface FederatedAgentCardView {
  agentId: string;
  version: string;
  displayName: string;
  description: string;
  roleId: string;
  roleGroup: string;
  focusTags: string[];
  skills: string[];
  preferredWorker: string | null;
  model: { modelId: string; isLocal: boolean | null; reasoningMode?: string };
  dataPolicy: string;
  permissionTier: string;
  networkScope: string | null;
  federationExposure: 'metadata_only' | 'callable';
  maxConcurrent: number | null;
}

export interface FederatedPeerAgentsSummaryView {
  nodeId: string;
  online: boolean;
  stale: boolean;
  source: string;
  cacheAgeMs: number | null;
  digest: string | null;
  agents: FederatedAgentCardView[];
  error?: string | null;
}

export interface NodeSummary {
  id: string;
  local?: boolean;
  online?: boolean;
  version?: string;
  priority?: number;
  tags?: string[];
  title?: string;
  url?: string;
  enabled?: boolean;
  readonly_only?: boolean;
  trust_zone?: string;
  allow_private_http?: boolean;
  default_workspace?: string;
  timeout_seconds?: number;
  description?: string;
  latency_ms?: number;
  error?: string;
  info?: Record<string, unknown>;
  circuit?: { state?: string; open?: boolean; failures?: number } | null;
  quality?: {
    eligible: boolean;
    reasonCode: string;
    scoreAdjustment: number;
    successRate: number | null;
    emaLatencyMs: number | null;
    circuitOpen: boolean;
  } | null;
  active_model_workers?: number;
  effective_model_limit?: number;
  device?: {
    platform?: string;
    cpu_cores?: number;
    memory_total_gb?: number;
    gpu_hint?: string;
  };
  deployment_runtime?: {
    managed?: boolean;
    active_release?: string | null;
  };
  readiness_layers?: {
    node?: { status?: string };
    tool?: { status?: string };
    worker?: { status?: string };
  };
}

export interface ReleaseCheckResult {
  current_version?: string;
  latest_tag?: string | null;
  latest_version?: string | null;
  update_available?: boolean;
  release_url?: string | null;
  release_notes?: string | null;
  repo?: string;
  published_at?: string | null;
  error?: string | null;
}

export interface UpgradeJobStatus {
  job_id?: string | null;
  state?: string;
  scope?: string | null;
  target_tag?: string | null;
  current_step?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  updated_at?: string | null;
  node_results?: Array<{ node_id: string; status: string; message?: string }>;
  logs?: string[];
  error?: string | null;
  hub_result?: { status: string; message: string; backup_dir?: string | null } | null;
  cancel_requested?: boolean;
  is_hub_node?: boolean;
}

export interface BackendModelEntrySummary {
  id: string;
  label?: string;
  enabled?: boolean;
  priority?: number;
  supports_tools?: boolean;
  max_context_tokens?: number;
  max_output_tokens?: number;
}

export interface BackendApiKeyView {
  id: string;
  label?: string;
  enabled?: boolean;
  has_api_key?: boolean;
  api_key_masked?: string;
  api_key_env?: string | null;
  api_key_env_set?: boolean;
  rpm_limit?: number | null;
}

export interface BackendHealthInfo {
  ok?: boolean;
  backend?: string;
  driver?: string;
  baseUrl?: string;
  latencyMs?: number;
  models?: string[];
  error?: string;
}

export interface BackendProbeConfigView {
  enabled?: boolean;
  interval_seconds?: number;
  skip_if_recently_used_sec?: number;
  check_tool_calling?: boolean;
  timeout_ms?: number;
}

export interface ModelHealthSnapshotView {
  backend: string;
  model_id: string;
  enabled?: boolean;
  status?: string;
  latency_ms?: number | null;
  supports_tools?: boolean | null;
  circuit_state?: string;
  error?: string | null;
  verification_state?: string;
}

export interface KeyHealthSnapshotView {
  backend: string;
  key_id: string;
  label?: string;
  enabled?: boolean;
  status?: string;
  cooldown_until?: string | null;
  consecutive_failures?: number;
  last_error?: string | null;
}

export interface CapabilityFallbackView {
  backend: string;
  model_id: string;
  reasoning_mode?: string;
  thinking_budget?: number;
  max_context_tokens?: number;
  max_output_tokens?: number;
}

export interface CapabilityBindingView {
  backend: string;
  model_id: string;
  reasoning_mode?: string;
  max_context_tokens?: number;
  max_output_tokens?: number;
  thinking_budget?: number;
  fallbacks?: CapabilityFallbackView[];
}

export interface BackendTestResult {
  ok?: boolean;
  backend?: string;
  driver?: string;
  baseUrl?: string;
  latencyMs?: number;
  models?: string[];
  error?: string;
  [key: string]: unknown;
}

export interface McpServerPresetSummary {
  id: string;
  title?: string;
  category?: string;
  description?: string;
  envHints?: string[];
  config?: Record<string, unknown>;
}

export interface WorkerPresetSummary {
  id: string;
  title?: string;
  description?: string;
  envHints?: string[];
  config?: Record<string, unknown>;
}

export interface BackendSummary {
  name: string;
  driver?: string;
  base_url?: string;
  health_check?: string;
  is_local?: boolean;
  enabled?: boolean;
  has_api_key?: boolean;
  api_key_masked?: string;
  api_key_env?: string | null;
  api_key_env_set?: boolean;
  api_keys?: BackendApiKeyView[];
  key_strategy?: 'round_robin' | 'failover' | string;
  compat?: { send_chat_template_kwargs?: boolean; send_response_format?: boolean };
  probe?: BackendProbeConfigView;
  models?: BackendModelEntrySummary[];
  source?: 'profile' | 'user' | 'override' | string;
  health?: BackendHealthInfo | null;
  capabilities?: Record<string, unknown>;
  ok?: boolean;
}

export interface WorkerSummary {
  id: string;
  name?: string;
  title?: string;
  description?: string;
  command?: string;
  args?: string[];
  protocol?: string;
  inference_mode?: string;
  enabled?: boolean;
  auth_state?: string;
  state?: string;
  auth_hint?: string;
  circuit_expires_at?: string | null;
  prompt_mode?: 'arg' | 'stdin' | string;
  output_mode?: 'text' | 'claude_json' | 'codex_jsonl' | string;
  capabilities?: string[];
  env?: Record<string, string>;
  auth_check?: {
    acp_args?: string[];
    acp_timeout_ms?: number;
    env_any?: string[];
    files_any?: string[];
    status_command?: string[];
    cache_ttl_ms?: number;
    auth_hint?: string;
  } | null;
  backend?: string | null;
  model_id?: string | null;
  use_node_backend_proxy?: boolean;
  network_policy?: string;
  use_os_sandbox?: boolean;
  fallback_to_builtin?: boolean;
  fallback_on_error?: boolean;
  timeout_seconds?: number;
  available?: boolean;
  resolved_path?: string | null;
  requires_backend?: boolean;
  execution_verified_at?: string;
  execution_verification_state?: string;
  acp_default_model?: string;
}

export interface StorageStatusSummary {
  pressure?: string;
  disk?: { used_percent?: number; available_bytes?: number; total_bytes?: number };
  totals?: { total_bytes?: number; runs_bytes?: number; outputs_bytes?: number };
}

export interface AgentSummary {
  id: string;
  name?: string;
  nickname?: string;
  chat_pinned?: boolean;
  chat_pinned_explicit?: boolean;
  avatar?: string | null;
  display_name?: string;
  tools?: string[];
  role?: string;
  source?: string;
  effective_enabled?: boolean;
  chat_exposure?: 'assistant' | 'subagent';
  description?: string;
  persona_overlay?: string | null;
  reasoning_style?: string | null;
  model_tier?: string | null;
  network_scope?: string | null;
  skills?: string[];
  memory_namespace?: string | null;
  allowed_workflows?: string[];
  mcp_tools?: Array<{ server: string; allow: string[] }> | null;
  soul?: string;
  has_custom_soul?: boolean;
  has_local_override?: boolean;
  delegation_enabled?: boolean;
  allowed_subagents?: string[];
  data_policy?: 'local_only' | 'cloud_allowed';
  preferred_worker?: string;
  version?: string;
  active_version?: string;
  owner?: string;
  enabled?: boolean;
  compatible?: boolean;
  compatibility_reason?: string | null;
  deprecated?: boolean;
  rollout_candidate?: boolean;
  versions_count?: number;
  compatibility?: { platforms?: string[]; architectures?: string[] };
  declared_capability?: { backend?: string | null; model_id?: string | null; capability?: string | null; adapter?: string | null; permission_tier?: string } & Record<string, unknown>;
  verified_runtime_readiness?: { overall_status?: string; verification_requested?: boolean } & Record<string, unknown>;
  links?: { capabilities: string; quality_report: string; versions: string; runs: string };
}

export interface AgentVersionItem {
  agent_id: string;
  version: string;
  role: string;
  active: boolean;
  deprecated: boolean;
  enabled: boolean;
  compatible: boolean;
  compatibility_reason: string | null;
  rollout_candidate: boolean;
  rollout_strategy: 'percentage' | 'allowlist' | null;
  deprecation_note?: string | null;
  owner?: string;
}

export type AgentRolloutPolicyInfo =
  | { strategy: 'percentage'; candidate_version: string; percentage: number; salt?: string }
  | { strategy: 'allowlist'; candidate_version: string; initiator_ids: string[] };

export interface AgentVersionEventItem {
  id: number;
  createdAt: string;
  agentId: string;
  action: string;
  actor: string;
  fromVersion: string | null;
  toVersion: string | null;
  reason: string | null;
  payload?: Record<string, unknown>;
}

export interface AgentRunSummaryItem {
  run_id: string;
  effective_adapter?: string | null;
  fallback_reason?: string | null;
  agent_id: string | null;
  agent_version: string | null;
  role: string;
  status: string;
  node_id: string;
  trace_id: string | null;
  parent_run_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  summary: string | null;
  error?: { code: string; message: string } | null;
  stop_reason: string | null;
  turns_used: number | null;
  tool_calls_used: number | null;
  tokens_used: number | null;
  child_runs_count: number;
  artifacts_count: number;
  verification_outcome?: string | null;
}

export interface AgentRunDetailData {
  status?: string;
  role?: string;
  agent_id?: string | null;
  agent_version?: string | null;
  node_id?: string;
  trace_id?: string | null;
  parent_run_id?: string | null;
  stop_reason?: string | null;
  run?: Record<string, unknown>;
  contract_summary?: (Record<string, unknown> & { objective?: string | null; acceptance_criteria?: string[] }) | null;
  plan_summary?: Record<string, unknown> | null;
  checkpoint?: Record<string, unknown> | null;
  child_runs?: Array<{
    run_id: string;
    agent_id: string | null;
    agent_version: string | null;
    role: string;
    status: string;
    created_at: string;
    finished_at: string | null;
    stop_reason: string | null;
  }>;
  artifacts?: Array<{ name: string; mimeType?: string; sizeBytes?: number }>;
  verification_result?: Record<string, unknown> | null;
  recovery_plan?: Record<string, unknown> | null;
  links?: { trace_timeline: string | null; quality_report: string; task_events: string };
}

export interface AgentQualityCohortItem {
  cohort: {
    agent_id: string;
    agent_version: string;
    role_id: string;
    role_group: string;
    difficulty_band: string;
  };
  sample_size: number;
  completed_tasks: number;
  status_counts: { succeeded: number; failed: number; timed_out: number; cancelled: number };
  success_rate: number | null;
  failure_rate: number | null;
  latency_ms?: { total_p50?: number | null; total_p95?: number | null; runtime_p50?: number | null; runtime_p95?: number | null } & Record<string, unknown>;
}

export interface AgentQualityReportData {
  generated_at?: string;
  window?: { days: number; since: string; until: string };
  minimum_sample_size?: number;
  scanned_agent_tasks?: number;
  included_terminal_tasks?: number;
  samples_truncated?: boolean;
  cohorts?: AgentQualityCohortItem[];
  evidence_sources?: string[];
  limitations?: string[];
  [key: string]: unknown;
}

export interface AgentEffectivePreview {
  display_name: string;
  avatar?: string;
  soul_source: 'custom' | 'role_default' | 'system_default';
  soul: string;
  builtin_tools: string[];
  skills: Array<{ id: string; name?: string; source: 'role' | 'agent' }>;
  mcp_tools: Array<{ server: string; allow: string[] }>;
  warnings: string[];
  tool_ceiling: Array<{ id: string; allowed: boolean; reason?: string }>;
}

export interface AgentConfigDetail {
  id: string;
  nickname?: string;
  chat_pinned?: boolean;
  chat_pinned_explicit?: boolean;
  avatar?: string | null;
  display_name?: string;
  name?: string;
  tools?: string[];
  effective?: AgentEffectivePreview;
  version?: string;
  owner?: string;
  role: string;
  enabled?: boolean;
  description?: string;
  soul?: string;
  persona_overlay?: string | null;
  skills?: string[];
  mcp_tools?: Array<{ server: string; allow: string[] }>;
  memory_namespace?: string;
  reasoning_style?: string;
  model_tier?: string;
  focus_bias?: string[];
  preferred_worker?: string;
  network_scope?: 'local_only' | 'any';
  data_policy?: 'local_only' | 'cloud_allowed';
  federation_exposure?: 'off' | 'metadata_only' | 'callable';
  federation_allowed_callers?: string[];
  federation_max_concurrent?: number;
  permission_profile?: string | null;
  effective_permission_profile?: string | null;
  recommended_permission_profile?: string;
  write_access?: string;
  permission_tier?: string;
  sandbox_profile?: string;
  effective_data_policy?: 'local_only' | 'cloud_allowed';
  effective_soul?: string;
  model_backend?: string;
  model_id?: string;
  extra_tools?: string[];
  max_turns?: number;
  subagent_policy?: 'auto_review' | 'always_ask' | 'auto_all' | null;
  allowed_workflows?: string[];
  chat_exposure?: 'assistant' | 'subagent';
  delegation_enabled?: boolean;
  allowed_subagents?: string[];
  source?: string;
  has_local_override?: boolean;
  compatibility?: { platforms?: string[]; architectures?: string[] };
}

export interface RoleSummaryInGroup {
  id: string;
  group?: string;
  name: string;
  description?: string;
  source?: string;
  enabled?: boolean;
  groupEnabled?: boolean;
  effectiveEnabled?: boolean;
  capability?: string | null;
  adapter?: string;
  worker_id?: string | null;
  allowed_workers?: string[] | null;
  default_worker?: string | null;
  data_policy?: string;
  write_access?: string;
  sandbox_profile?: string;
  permission_tier?: string;
  tools?: string[];
  mcp_tools?: Array<{ server: string; allow: string[] }>;
  skills?: string[];
  soulContent?: string;
  timeout_seconds?: number;
  max_turns?: number;
  allow_nested_subagents?: boolean;
  queue_priority?: number;
  max_concurrent_tasks?: number | null;
  result_schema?: string;
}

export interface RoleGroupSummary {
  id: string;
  name?: string;
  title?: string;
  description?: string;
  enabled?: boolean;
  default_adapter?: string;
  default_sandbox_profile?: string;
  default_allowed_workers?: string[];
  roles: RoleSummaryInGroup[];
}

export interface SharedSkillSummary {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  source?: string;
  required_tools?: string[];
  optional_mcp_servers?: string[];
  tags?: string[];
}

export interface McpServerSummary {
  id: string;
  name?: string;
  transport?: string;
  enabled?: boolean;
  description?: string;
  command?: string;
  args?: string[];
  url?: string;
  network_policy?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  tools?: string[];
  connected?: boolean;
  discovered_tool_count?: number;
  cwd?: string;
  max_concurrency?: number;
  tool_timeout_seconds?: number;
  idle_ttl_seconds?: number;
  cached_tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  in_flight?: number;
  last_tested_at?: string;
}

export interface AgentMemoryEntry {
  namespace: string;
  entryKey: string;
  kind: 'episodic' | 'semantic' | 'cursor' | 'rule';
  status?: 'active' | 'proposed';
  value: unknown;
  summary?: string | null;
  updatedAt?: string;
}

export interface AgentMemorySearchHit {
  entry: AgentMemoryEntry;
  score: number;
  matchSource: 'fts5' | 'lexical';
}

export interface ChatInputAttachmentPayload {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface ChatInputAttachmentMetaView {
  name: string;
  kind: 'image' | 'office' | 'text';
  mimeType: string;
  sizeBytes: number;
  truncated?: boolean;
}

export interface ThreadContextStatsView {
  totalMessages: number;
  activeMessages: number;
  activeEstTokens: number;
  contextWindowTokens: number;
  utilizationPct: number;
  recommendCompact: boolean;
  lastCompactedAt: string | null;
  lastCompactedCount: number;
}

export interface ThreadAnalyticsLedger {
  threadId: string;
  totalTokens: number;
  reworkTokens: number;
  reworkWasteRatio: number;
  reworkBubbles: number;
  earlyStoppedTurns: number;
  steeringCount: number;
  verifiedPasses: number;
  verifiedFailures: number;
  byStageCount: Record<string, number>;
}

export interface TaskTraceTimelineView {
  runId: string;
  totalMs: number;
  byCategoryMs: Record<'llm' | 'tool' | 'mcp' | 'remote' | 'queue' | 'other', number>;
  spans: Array<{
    id: string;
    category: 'llm' | 'tool' | 'mcp' | 'remote' | 'queue' | 'other';
    label: string;
    startMs: number;
    durationMs: number;
    offsetPct: number;
    widthPct: number;
  }>;
}

export interface TeamRunMemberResultView {
  memberId: string;
  label?: string | null;
  agentId?: string | null;
  roleId?: string;
  status?: string;
  summary?: string;
  durationMs?: number;
  taskRunId?: string | null;
}

export interface TeamRunOutcomeView {
  teamId: string;
  teamName?: string;
  status?: string;
  summary: string;
  output?: string;
  finalOutput?: Record<string, unknown> | null;
  score?: number;
  durationMs?: number;
  memberResults?: TeamRunMemberResultView[];
}

export type ReasoningBudgetPreset = 'small' | 'medium' | 'large';

export interface InterrogateFindingView {
  title: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  command: string;
  observedOutput: string;
  expectedBehavior: string;
  rootCause: string;
  location?: string | null;
  reportedBy: string[];
}

export interface InterrogateReportView {
  intent: string;
  verifiedFindings: InterrogateFindingView[];
  droppedCountsByReviewer: Record<string, number>;
  droppedReasonsByReviewer?: Record<string, string[]>;
  totalRawFindings: number;
  totalVerifiedFindings: number;
  totalDroppedFindings: number;
  reviewerCount: number;
  decidedAt: string;
}

export interface DecisionTrailEntryView {
  ts: string;
  runId: string;
  phase: string;
  decision: string;
  why: string;
  evidenceRef: string;
  result: string;
  actorId?: string | null;
  relaxedGate?: boolean;
  countersignedBy?: string | null;
}

export interface DecisionTrailAttentionFlagView {
  code: string;
  severity: 'high' | 'medium' | 'low';
  entryIndex: number;
  phase: string;
  message: string;
}

export interface ProjectVerificationFeatureView {
  id: string;
  name: string;
  entry_point: string;
  steps: string[];
  observable_end_state: string;
  gotchas?: string[];
}

export interface ProjectVerificationSpecView {
  schema_version: 1;
  app_name: string;
  surface: 'web_ui' | 'cli' | 'api' | 'service' | 'library';
  launch: {
    command: string;
    ready_signal: string;
    data_dir_isolation?: string;
    env?: Record<string, string>;
  };
  doctor: {
    command: string;
    expected_signal: string;
  };
  drive: {
    harness: string;
    notes?: string;
  };
  evidence: {
    output_dir: string;
    artifacts: string[];
    keep_after_cleanup: boolean;
  };
  cleanup: {
    command: string;
    kill_owned_only: boolean;
  };
  features: ProjectVerificationFeatureView[];
  updated_at?: string;
}

export interface VerificationSpecAuditView {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface TeamRunSummary {
  runId: string;
  kind?: string;
  mode?: string;
  threadId?: string | null;
  archived?: boolean;
  status: string;
  prompt?: string;
  teamId?: string;
  teamIds?: string[];
  rubric?: string[];
  winnerTeamId?: string | null;
  humanWinnerTeamId?: string | null;
  humanWinnerNote?: string | null;
  judgeVerdict?: {
    winnerTeamId?: string | null;
    winnerTeamName?: string | null;
    rationale?: string;
    scoresByTeamId?: Record<string, number>;
    judgedBy?: string;
    blinded?: boolean;
    candidateLabels?: Record<string, string>;
    crossVendorStatus?: 'verified' | 'same_vendor_warning' | 'unknown';
    judgeVendor?: string | null;
    participantVendors?: string[];
    swapOrderChecked?: boolean;
    positionBiasDetected?: boolean;
    graftSummary?: string | null;
    graftedFromTeamIds?: string[];
    interrogateReport?: InterrogateReportView | null;
  } | null;
  createdAt?: string;
  updatedAt?: string;
  results?: TeamRunOutcomeView[];
}

export interface ScheduleSummary {
  scheduleId: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  targetKind: 'agent' | 'workflow';
  targetId: string;
  taskPrompt?: string | null;
  triggerKind: 'cron' | 'interval' | 'event';
  cronExpr?: string | null;
  intervalSeconds?: number | null;
  timezone?: string;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  lastStatus?: string | null;
  consecutiveFailures?: number;
  targetVersion?: string | null;
  inputs?: Record<string, unknown>;
  eventType?: string | null;
  overlapPolicy?: 'skip' | 'allow' | 'cancel_previous';
  misfirePolicy?: 'skip_stale' | 'run_once';
  maxDailyRuns?: number;
  dailyTokenBudget?: number | null;
  maxConsecutiveFailures?: number;
  memoryNamespace?: string | null;
  preflightTool?: string | null;
  preflightArgs?: Record<string, unknown>;
}

export interface OpsLedgerItem {
  ledger_id: string;
  action_kind: string;
  target_node_id: string | null;
  decision: 'auto' | 'require_approval' | 'blocked' | string;
  status: string;
  reasons?: string[] | null;
  initiator?: string;
  actor?: string;
  created_at: string;
  started_at?: string | null;
  finished_at?: string | null;
  verification_verified?: boolean | null;
}

export interface OpsCircuitState {
  open_until: string | null;
  consecutive_failures: number;
}

export interface OpsAutonomyView {
  config?: OpsAutonomyConfig;
  source?: 'defaults' | 'file' | 'invalid_fail_closed' | string;
  circuits?: Record<string, OpsCircuitState>;
  hub_configured?: boolean;
  hub_node_id?: string | null;
}

export interface OpsHubConnectionView {
  configured?: boolean;
  hub_url?: string | null;
  hub_node_id?: string | null;
  token_env?: string | null;
  has_token?: boolean;
  saved?: boolean;
}

export interface OpsHubTestResult {
  ok?: boolean;
  code?: string;
  message?: string;
  hub_node_id?: string | null;
  node_count?: number;
}

export interface WorkflowNodeDef {
  id: string;
  kind: 'agent' | 'worker_tool' | 'team' | 'compete' | 'quality_gate' | 'approval' | 'artifact' | 'subworkflow' | 'condition';
  description?: string;
  dependsOn: string[];
  roleId?: string;
  agentId?: string;
  agentRequirements?: Record<string, unknown>;
  taskPrompt?: string;
  maxTurns?: number;
  mcpTools?: Array<{ server: string; allow: string[] }>;
  acceptDegradedFulfillment?: boolean;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  runtimeDependencies?: Record<string, unknown>;
  competeConfig?: Record<string, unknown>;
  teamConfig?: { teamId: string; modeOverride?: string; targetNode?: string };
  blackboardWriteNamespaces?: string[];
  conditionExpression?: string;
  qualityGateValidatorIds?: string[];
  qualityGatePolicy?: Record<string, unknown>;
  approverPolicy?: string;
  artifactName?: string;
  subworkflowId?: string;
  subworkflowVersion?: string;
  approvedSubworkflow?: boolean;
  timeoutSeconds?: number;
  failurePolicy?: string;
  requiredPermissionTier?: string;
  inputMappings?: Record<string, string>;
  outputFields?: string[];
}

export interface WorkflowDefinitionDoc {
  schemaVersion: number;
  workflowId: string;
  name: string;
  owner?: string;
  description?: string;
  tags?: string[];
  maxParallel?: number;
  failurePolicy?: string;
  inputSchema?: { fields?: Record<string, { type?: string; required?: boolean; default?: unknown; description?: string }> };
  outputSchema?: { fields?: Record<string, { type?: string; required?: boolean; description?: string }> };
  permissionRequirements?: { maxTier?: string; allowedTools?: string[]; requireHumanApprovalForWrites?: boolean };
  compatibility?: { minKdkVersion?: string };
  placement?: { scope?: string; strategy?: string; roleReadinessPolicy?: string; allowedNodes?: string[] };
  runtimeDependencies?: Record<string, unknown>;
  nodes: WorkflowNodeDef[];
  edges?: Array<{ from: string; to: string; condition?: string }>;
}

export interface TeamSummary {
  id: string;
  name: string;
  description?: string;
  mode: string;
  leadAgentId?: string | null;
  leadRoleId?: string | null;
  sharedInstructions?: string | null;
  defaultGroupPolicy?: 'smart_host' | 'all_discuss' | 'coordinator_only';
  members?: Array<{
    memberId?: string;
    agentId?: string | null;
    role?: string;
    roleId?: string;
    label?: string | null;
    responsibility?: string | null;
    personaHint?: string | null;
    workerRef?: string | null;
  }>;
}

export interface ProjectSummary {
  id: string;
  name?: string;
  title?: string;
  description?: string;
  mode?: string;
  root_path?: string;
  path?: string;
  node_id?: string;
  archived?: boolean;
  created_at?: string;
  last_active_at?: string;
  output_files?: Array<{ name: string; size?: number; mtime?: string }>;
  context_markdown?: string;
  exists_locally?: boolean;
}

export interface ProjectExtensionsView {
  project_id: string;
  has_kdk_dir: boolean;
  has_project_md: boolean;
  has_verification_yaml: boolean;
  instructions: {
    present: boolean;
    relative_path?: string;
    size_bytes?: number;
    truncated?: boolean;
    preview?: string;
  };
  skills: Array<{
    id: string;
    name: string;
    description: string;
    relative_path: string;
    size_bytes: number;
  }>;
  workflows: Array<{
    id: string;
    name: string;
    description: string;
    relative_path: string;
    size_bytes: number;
  }>;
  warnings: string[];
}

export interface ProjectExtensionsScaffoldResult extends ProjectExtensionsView {
  created: string[];
  skipped: string[];
}

export interface TaskSummary {
  run_id: string;
  role: string;
  status: string;
  node_id?: string;
  summary?: string | null;
  approval_status?: string | null;
  created_at?: string;
  finished_at?: string | null;
  artifacts?: Array<{ name: string; mimeType?: string; sizeBytes?: number }>;
  agent_id?: string;
  metrics?: Record<string, unknown>;
  error?: { code?: string; message?: string } | null;
  result?: unknown;
  audit?: Record<string, unknown>;
  audit_context?: Record<string, unknown> | null;
  worker?: Record<string, unknown>;
  fulfillment?: string;
  execution_mode?: string;
  fallback_plan_id?: string;
  degradation_reason?: string;
  [key: string]: unknown;
}

export interface WorkflowCatalogSummary {
  workflowId: string;
  versionsCount?: number;
  name?: string;
  owner?: string;
  tags?: string[];
  activeVersion?: string | null;
  latestPublishedVersion?: string | null;
  latestVersion?: string | null;
  states?: Record<string, string>;
  description?: string;
  updatedAt?: string;
}

export interface WorkflowApprovalContext {
  summary?: string;
  approverPolicy?: string;
  stageId?: string;
  description?: string;
  reviewInputs?: {
    review_sections?: Array<{ title: string; content: string }>;
    validation_issues?: string[];
    validation_ok?: boolean;
  };
  artifacts?: Array<{
    artifactId: string;
    stageId: string;
    uri: string;
    mimeType?: string;
    sizeBytes?: number;
    producerNodeId?: string;
  }>;
  availableActions?: {
    approve?: boolean;
    reject?: boolean;
    supportsRedoStages?: boolean;
    redoCandidateStages?: string[];
    allowedInputOverrideKeys?: string[];
  };
  decisionTrail?: DecisionTrailEntryView[];
  attentionFlags?: DecisionTrailAttentionFlagView[];
}

export interface WorkflowStageRecord {
  nodeId: string;
  kind: string;
  status: string;
  assignedNodeId?: string;
  taskRunId?: string | null;
  summary?: string | null;
  errorMessage?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  approvalContext?: WorkflowApprovalContext | null;
  fulfillment?: string | null;
}

export interface WorkflowRunSummary {
  runId: string;
  workflowId: string;
  sessionId?: string | null;
  chatThreadId?: string | null;
  workflowVersion?: string;
  pinnedVersion?: string;
  status: string;
  startedAt?: string;
  finishedAt?: string | null;
  stages?: Record<string, WorkflowStageRecord>;
  snapshot?: {
    definition?: WorkflowDefinitionDoc;
    pinnedVersion?: string;
    placementSnapshot?: { stageAssignments?: Record<string, Record<string, unknown>> };
  };
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown> | null;
  createdAt?: string;
  updatedAt?: string;
  errorMessage?: string | null;
}

export interface WorkflowArtifactRecord {
  artifactId: string;
  stageId: string;
  uri: string;
  mimeType?: string;
  sizeBytes?: number;
  producerNodeId?: string;
}

export interface PendingApprovalItem extends WorkflowApprovalContext {
  runId: string;
  workflowId: string;
  workflowVersion?: string;
  stageId: string;
  approverPolicy?: string;
  summary?: string;
  approvalContext?: WorkflowApprovalContext | null;
}

export interface IncidentSummary {
  id: number;
  severity: string;
  category: string;
  status: string;
  title?: string;
  summary?: string;
  resourceId?: string;
  updatedAt?: string;
  titleCode?: string;
  nodeId?: string;
  occurrenceCount?: number;
  lastSeenAt?: string;
  resource?: { kind?: string; id?: string };
}

export interface SessionRecordView {
  sessionId: string;
  title: string;
  workMode: 'session' | 'project';
  projectId: string | null;
  clientId: string | null;
  defaultNodeId: string | null;
  tags: string[];
  summary: string | null;
  pinned: boolean;
  archived: boolean;
  taskCount: number;
  lastTaskAt: string | null;
  lastTaskStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionTurnView {
  runId: string;
  role: string;
  task: string;
  status: string;
  createdAt: string;
  finishedAt: string | null;
  artifacts: unknown[];
  transcript: string | null;
}

export interface ChatThreadDeletionPreviewView {
  threadId: string;
  title: string;
  mode: string;
  bound: boolean;
  bound_session_id: string | null;
  attributable_task_count: number;
  pending_blockers_count: number;
  blockers: Array<{ code: string; runId?: string }>;
  note?: string;
}

export interface SessionDeletionPreviewView {
  sessionId: string;
  mode: 'cleanup' | 'all';
  taskCount: number;
  fileCount: number;
  totalBytes: number;
  deletable: boolean;
  blockers: Array<{ code: string; runId?: string }>;
  skippedSharedAssets: Array<{ runId: string; uri: string; artifactId: string }>;
  linked_chat_thread_id?: string | null;
}

export interface SessionDeletionResultView {
  deleted?: boolean;
  sessionId?: string;
  mode?: string;
  taskCount?: number;
  quarantineJobId?: string | null;
  quarantinedFileCount?: number;
  quarantinedBytes?: number;
  linked_chat_deleted?: boolean;
}

export interface IncidentEvidenceView {
  occurredAt?: string;
  severity?: string;
  summaryCode?: string;
  eventType?: string;
  details?: Record<string, unknown>;
}

export interface IncidentDetailView {
  id: number;
  titleCode: string;
  category: string;
  severity: string;
  status: string;
  resource?: { kind?: string; id?: string };
  nodeId?: string;
  runId?: string;
  traceId?: string;
  correlationId?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  occurrenceCount?: number;
  acknowledgedAt?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  resolutionCode?: string;
  evidence?: IncidentEvidenceView[];
}

export interface MetricSampleView {
  name: string;
  kind?: string;
  value: number;
  unit: string;
  subject: { kind: string; id: string };
  sampledAt: string;
  source?: string;
  confidence?: string | number;
  attribution?: string;
  freshnessTtlMs?: number;
}

export interface StoredMetricSampleView {
  id?: number;
  sample?: MetricSampleView;
  name?: string;
  value?: number;
}

export interface MetricDefinitionView {
  name: string;
  unit?: string;
  [key: string]: unknown;
}

export interface ChatThreadSummary {
  threadId: string;
  title?: string;
  targetKind?: string;
  targetId?: string;
  updatedAt?: string;
  lastActivityAt?: string;
  messageCount?: number;
  archived?: boolean;
  projectId?: string | null;
  lastWorkspace?: string | null;
  sessionId?: string | null;
}

export interface LinkedWorkflowRef {
  runId: string;
  workflowId: string;
  status: string;
  awaitingApprovalStage?: string | null;
  summary?: string;
}

export interface SubagentProposalItemView {
  itemId: string;
  kind: 'agent' | 'instance';
  agentId: string | null;
  instanceId: string | null;
  role: string;
  label: string;
  task: string;
  inputs?: Record<string, unknown>;
  runId: string | null;
  run_status?: string;
  run_summary?: string | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  channelId?: 'direct_write' | 'external_worker_write' | 'kimi_code_write' | 'worktree_writer';
  workerRef?: string;
  fileContentRef?: { stagedPath: string; sha256: string; bytes: number; preview: string };
}

export interface SubagentProposalView {
  proposalId: string;
  threadId: string | null;
  parentRunId: string;
  parentAgentId: string | null;
  parentRole: string;
  tenantId: string | null;
  status: 'pending' | 'running' | 'completed' | 'cancelled' | 'failed';
  decision: 'approve' | 'inline' | 'cancel' | null;
  policy: string;
  reason: string;
  items: SubagentProposalItemView[];
  originalRequest: string;
  parentSummary: string | null;
  workspace: string | null;
  originMessageId: number | null;
  synthesisRunId: string | null;
  error: string | null;
  createdAt: string;
  decidedAt: string | null;
  finishedAt: string | null;
  selectionMode?: 'multi' | 'single';
}

export interface ChatFileAttachment {
  name: string;
  sizeBytes?: number;
  mimeType?: string;
  source: 'artifact' | 'workspace';
  runId: string;
  relativePath?: string;
  artifactName?: string;
  downloadUrl: string;
  previewUrl?: string;
}

export interface ChatMessageItem {
  id?: string | number;
  role: 'user' | 'assistant' | 'system';
  senderRole?: string;
  senderLabel?: string;
  targetId?: string;
  content: string;
  createdAt?: string;
  runId?: string | null;
  metadata?: {
    linkedWorkflows?: LinkedWorkflowRef[];
    teamRunId?: string;
    childRuns?: ChatMessageItem['child_runs'];
    taskRunId?: string;
    pendingTaskCompletion?: boolean;
    generalSummary?: string;
    files?: ChatFileAttachment[];
    agentId?: string;
  };
  linkedWorkflows?: LinkedWorkflowRef[];
  child_runs?: Array<{
    run_id: string;
    role: string;
    agent_id: string | null;
    status: string;
    summary: string | null;
  }>;
}

export interface ParsedTaskArtifactUri {
  taskRunId: string;
  name: string;
}

export function parseArtifactUri(uri: string): ParsedTaskArtifactUri | null {
  const m = /^kdk:\/\/tasks\/([^/]+)\/artifacts\/(.+)$/.exec(uri.trim());
  if (!m?.[1] || !m[2]) return null;
  return { taskRunId: m[1], name: m[2] };
}

export function artifactDownloadUrl(taskRunId: string, name: string, inline = false): string {
  const base = `/api/tasks/${encodeURIComponent(taskRunId)}/artifacts/${encodeURIComponent(name)}/download`;
  return inline ? `${base}?inline=1` : base;
}

async function apiJson<T>(url: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const timeoutSignal =
    timeoutMs && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    signal: timeoutSignal ?? init?.signal ?? undefined,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: { message: text || `HTTP ${res.status}` } };
  }
  if (!res.ok) {
    throw buildApiError(parsed, res.status);
  }
  return parsed as T;
}

async function apiJsonResult<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: unknown = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { error: { message: text || `HTTP ${res.status}` } };
  }
  if (!res.ok && !shouldReturnProbeBody(parsed, res.status)) {
    throw buildApiError(parsed, res.status);
  }
  return parsed as T;
}

export const api = {
  getSession: () => apiJson<AuthSessionState>('/auth/session'),
  login: (token: string) =>
    apiJson<{ ok: boolean }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  signOut: () => apiJson<{ ok: boolean }>('/auth/session/end', { method: 'POST' }),

  getStatus: () => apiJson<StatusSnapshot>('/api/status'),
  getFederationAgentDirectory: (refresh?: boolean) =>
    apiJson<{ checkedAt?: string; ttlMs?: number; localNodeId?: string; items?: FederatedPeerAgentsSummaryView[] }>(
      refresh ? '/api/federation/agent-directory?refresh=1' : '/api/federation/agent-directory',
    ),
  getNodes: (refresh?: boolean) =>
    apiJson<{ local?: NodeSummary; nodes?: NodeSummary[]; config_path?: string }>(
      refresh ? '/api/nodes?refresh=1' : '/api/nodes',
    ),
  getAgentsCatalog: (verify?: boolean) =>
    apiJson<{ agents?: AgentSummary[]; tombstoned_agent_ids?: string[]; generated_at?: string }>(
      verify ? '/api/agents/catalog?verify=true' : '/api/agents/catalog',
    ),
  getAgentConfig: (id: string) => apiJson<{ agent: AgentConfigDetail }>(`/api/agents/${encodeURIComponent(id)}`),
  getTeams: () => apiJson<{ teams?: TeamSummary[] }>('/api/teams'),
  getProjects: () => apiJson<{ projects?: ProjectSummary[] }>('/api/projects'),
  getTasks: (opts?: { limit?: number; approvalStatus?: string; status?: string }) => {
    const params = new URLSearchParams({ limit: String(opts?.limit ?? 40) });
    if (opts?.approvalStatus) params.set('approval_status', opts.approvalStatus);
    if (opts?.status) params.set('status', opts.status);
    return apiJson<{ tasks?: TaskSummary[] }>(`/api/tasks?${params.toString()}`);
  },
  getTaskDiff: (runId: string) =>
    apiJson<{ diff?: string; changed_files?: string[]; patch?: string; patch_diff?: string; summary?: string }>(
      `/api/tasks/${encodeURIComponent(runId)}/diff`,
    ),
  previewTaskRollback: (runId: string) =>
    apiJson<{
      available: boolean;
      already_rolled_back: boolean;
      rolled_back_at: string | null;
      workspace_root: string | null;
      diff_available: boolean;
      changed_files: string[];
      conflict_count: number;
      files: Array<{
        path: string;
        action: 'restore' | 'delete';
        rollbackable: boolean;
        conflict: boolean;
        current_state: string;
        reason?: string;
      }>;
    }>(`/api/tasks/${encodeURIComponent(runId)}/rollback/preview`),
  rollbackTaskChanges: (runId: string, force = false) =>
    apiJson<{
      ok: boolean;
      restored: string[];
      deleted: string[];
      skipped: string[];
      rolled_back_at: string;
    }>(`/api/tasks/${encodeURIComponent(runId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ force }),
    }),
  approveTask: (runId: string, note: string) =>
    apiJson<Record<string, unknown>>(`/api/tasks/${encodeURIComponent(runId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),
  rejectTask: (runId: string, note: string) =>
    apiJson<Record<string, unknown>>(`/api/tasks/${encodeURIComponent(runId)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),
  getArtifactText: (runId: string, name: string) =>
    apiJson<{ content?: string; text?: string; truncated?: boolean; sizeBytes?: number }>(
      `/api/tasks/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(name)}?max_bytes=131072`,
    ),

  getWorkflows: () => apiJson<{ workflows?: WorkflowCatalogSummary[] }>('/api/workflows'),
  getWorkflowVersion: (workflowId: string, version: string) =>
    apiJson<{ version?: { definition?: WorkflowDefinitionDoc; status?: string; version?: string }; definition?: WorkflowDefinitionDoc }>(
      `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}`,
    ),
  validateWorkflowDefinition: (definition: WorkflowDefinitionDoc, resolvePlacement = false) =>
    apiJson<{ ok?: boolean; issues?: Array<{ code?: string; path?: string; message: string }>; validation?: { ok: boolean; issues?: Array<{ code?: string; path?: string; message: string }> } }>(`/api/workflows/validate${resolvePlacement ? '?resolve_placement=true' : ''}`, {
      method: 'POST',
      body: JSON.stringify({ definition, resolve_placement: resolvePlacement }),
    }),
  getWorkflowVersions: (workflowId: string) =>
    apiJson<{
      versions?: Array<{ version?: string; state?: string; active?: boolean; definition?: WorkflowDefinitionDoc; updatedAt?: string }>;
      events?: Array<{ id: number; action: string; version: string; fromState?: string | null; toState?: string; actor?: string; reason?: string | null; recordedAt?: string }>;
    }>(`/api/workflows/${encodeURIComponent(workflowId)}/versions`),
  getWorkflowVersionFull: (workflowId: string, version: string) =>
    apiJson<{ version: { version: string; state: string; active?: boolean; definition?: WorkflowDefinitionDoc } }>(
      `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}`,
    ),
  updateWorkflowDraft: (workflowId: string, version: string, definition: WorkflowDefinitionDoc) =>
    apiJson<Record<string, unknown>>(
      `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}`,
      { method: 'PUT', body: JSON.stringify({ definition }) },
    ),
  validateWorkflowVersion: (workflowId: string, version: string) =>
    apiJson<{ validation?: { ok: boolean; issues?: Array<{ path?: string; message: string }> } }>(
      `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/validate`,
      { method: 'POST', body: '{}' },
    ),
  createWorkflowDraft: (workflowId: string, version: string, definition: WorkflowDefinitionDoc) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}/drafts`, {
      method: 'POST',
      body: JSON.stringify({ version, definition }),
    }),
  publishWorkflowVersion: (workflowId: string, version: string, allowBreakingUpgrade = false) =>
    apiJson<Record<string, unknown>>(
      `/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/publish`,
      { method: 'POST', body: JSON.stringify({ allow_breaking_upgrade: allowBreakingUpgrade }) },
    ),
  deleteWorkflowVersion: (workflowId: string, version: string) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}`, {
      method: 'DELETE',
    }),
  deleteWorkflow: (workflowId: string) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}`, { method: 'DELETE' }),
  rollbackWorkflowVersion: (workflowId: string, version: string, reason: string) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ version, reason }),
    }),
  deprecateWorkflowVersion: (workflowId: string, version: string, reason: string) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/deprecate`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  archiveWorkflowVersion: (workflowId: string, version: string) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}/versions/${encodeURIComponent(version)}/archive`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getWorkflowFleetReadiness: (workflowId: string, version?: string) =>
    apiJson<Record<string, unknown>>(
      `/api/workflows/${encodeURIComponent(workflowId)}/fleet-readiness${version ? `?version=${encodeURIComponent(version)}` : ''}`,
    ),
  syncWorkflowTools: (workflowId: string, options?: { version?: string; dry_run?: boolean; overwrite?: boolean }) =>
    apiJson<Record<string, unknown>>(`/api/workflows/${encodeURIComponent(workflowId)}/sync-tools`, {
      method: 'POST',
      body: JSON.stringify({ ...(options ?? {}) }),
    }),
  pullWorkflowTool: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/workflows/tools/pull', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getWorkflowTemplates: () =>
    apiJson<{ templates?: Array<{ id?: string; title?: string; name?: string; description?: string; version?: string; definition?: WorkflowDefinitionDoc }> }>('/api/workflows/templates'),
  inspectWorkflowBundle: (bundle: unknown) =>
    apiJson<Record<string, unknown>>('/api/workflows/bundles/inspect', {
      method: 'POST',
      body: JSON.stringify({ bundle }),
    }),
  importWorkflowBundle: (
    bundle: unknown,
    optionsOrConfirm?: boolean | {
      install_tools?: boolean;
      conflict_policy?: 'fail' | 'rename_id' | 'bump_version' | 'skip';
      override_workflow_id?: string;
      dry_run?: boolean;
    },
  ) =>
    apiJson<Record<string, unknown>>('/api/workflows/bundles/import', {
      method: 'POST',
      body: JSON.stringify(buildBundleImportBody(bundle, optionsOrConfirm)),
    }),
  upsertAgent: (agentId: string, body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  updateAgentPersona: (agentId: string, body: Record<string, unknown>) =>
    apiJson<{ agent: AgentConfigDetail }>(`/api/agents/${encodeURIComponent(agentId)}/persona`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  createAgent: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/agents', { method: 'POST', body: JSON.stringify(body) }),
  restoreAgentDefault: (agentId: string) =>
    apiJson<Record<string, unknown>>(`/api/agents/${encodeURIComponent(agentId)}/restore-default`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  deleteAgent: (agentId: string) =>
    apiJson<Record<string, unknown>>(`/api/agents/${encodeURIComponent(agentId)}`, { method: 'DELETE' }),
  getAgentVersions: (agentId: string) =>
    apiJson<{ versions: AgentVersionItem[]; rollout?: AgentRolloutPolicyInfo | null }>(
      `/api/agents/${encodeURIComponent(agentId)}/versions`,
    ),
  registerAgentVersion: (agentId: string, body: Record<string, unknown>) =>
    apiJson<{ release?: Record<string, unknown> }>(`/api/agents/${encodeURIComponent(agentId)}/versions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  activateAgentVersion: (agentId: string, body: { version: string; reason: string; allow_deprecated?: boolean }) =>
    apiJson<Record<string, unknown>>(`/api/agents/${encodeURIComponent(agentId)}/activate`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  rollbackAgentVersion: (agentId: string, body: { version: string; reason: string; allow_deprecated?: boolean }) =>
    apiJson<Record<string, unknown>>(`/api/agents/${encodeURIComponent(agentId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deprecateAgentVersion: (agentId: string, body: { version: string; note: string }) =>
    apiJson<Record<string, unknown>>(`/api/agents/${encodeURIComponent(agentId)}/deprecate`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  setAgentRollout: (agentId: string, policy: Record<string, unknown> | null) =>
    apiJson<{ policy?: AgentRolloutPolicyInfo | null }>(`/api/agents/${encodeURIComponent(agentId)}/rollout`, {
      method: 'POST',
      body: JSON.stringify({ policy }),
    }),
  getAgentVersionEvents: (agentId: string, opts?: { limit?: number; after_id?: number }) => {
    const params = new URLSearchParams();
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.after_id !== undefined) params.set('after_id', String(opts.after_id));
    const qs = params.toString();
    return apiJson<{ events?: AgentVersionEventItem[]; next_after_id?: number; has_more?: boolean }>(
      `/api/agents/${encodeURIComponent(agentId)}/version-events${qs ? `?${qs}` : ''}`,
    );
  },
  getAgentCapabilities: (agentId: string, opts?: { verify?: boolean; version?: string }) => {
    const params = new URLSearchParams();
    if (opts?.verify) params.set('verify', 'true');
    if (opts?.version) params.set('version', opts.version);
    const qs = params.toString();
    return apiJson<Record<string, unknown>>(
      `/api/agents/${encodeURIComponent(agentId)}/capabilities${qs ? `?${qs}` : ''}`,
    );
  },
  getAgentRuns: (query?: string) =>
    apiJson<{ runs?: AgentRunSummaryItem[]; total?: number }>(`/api/agents/runs${query ?? ''}`),
  getAgentRunDetail: (runId: string) =>
    apiJson<{ detail: AgentRunDetailData }>(`/api/agents/runs/${encodeURIComponent(runId)}`),
  getAgentQualityReport: (pathOrQuery?: string) => {
    const q = pathOrQuery ?? '';
    const url = q.startsWith('/api/agents/quality') ? q : `/api/agents/quality${q}`;
    return apiJson<AgentQualityReportData>(url);
  },
  planAgentRoute: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/agents/route', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getRoleGroups: () =>
    apiJson<{ groups?: RoleGroupSummary[]; tombstoned_role_ids?: string[]; tombstoned_group_ids?: string[]; capabilities?: string[] }>('/api/groups'),
  createRole: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/roles', { method: 'POST', body: JSON.stringify(body) }),
  saveRole: (group: string, name: string, body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>(`/api/roles/${encodeURIComponent(group)}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  patchRoleEnabled: (group: string, name: string, enabled: boolean) =>
    apiJson<Record<string, unknown>>(`/api/roles/${encodeURIComponent(group)}/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteRole: (group: string, name: string) =>
    apiJson<Record<string, unknown>>(`/api/roles/${encodeURIComponent(group)}/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  restoreRole: (group: string, name: string) =>
    apiJson<Record<string, unknown>>(`/api/roles/${encodeURIComponent(group)}/${encodeURIComponent(name)}/restore-default`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  createGroup: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/groups', { method: 'POST', body: JSON.stringify(body) }),
  patchGroupEnabled: (groupId: string, enabled: boolean) =>
    apiJson<Record<string, unknown>>(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteGroup: (groupId: string) =>
    apiJson<Record<string, unknown>>(`/api/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' }),
  restoreGroup: (groupId: string) =>
    apiJson<Record<string, unknown>>(`/api/groups/${encodeURIComponent(groupId)}/restore-default`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  saveSkill: (domain: string, name: string, body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>(`/api/skills/${encodeURIComponent(domain)}/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getSkillDetail: (skillId: string) => {
    const parts = skillId.split('/').map((p) => encodeURIComponent(p));
    return apiJson<{ skill: { id: string; name?: string; description?: string; content?: string; required_tools?: string[]; optional_mcp_servers?: string[]; tags?: string[]; source?: string } }>(
      `/api/skills/${parts.join('/')}`,
    );
  },
  deleteSkill: (domain: string, name: string) =>
    apiJson<Record<string, unknown>>(`/api/skills/${encodeURIComponent(domain)}/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  saveMcpServer: (serverId: string, body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>(`/api/mcp-servers/${encodeURIComponent(serverId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  patchMcpServerEnabled: (serverId: string, enabled: boolean) =>
    apiJson<Record<string, unknown>>(`/api/mcp-servers/${encodeURIComponent(serverId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteMcpServer: (serverId: string) =>
    apiJson<Record<string, unknown>>(`/api/mcp-servers/${encodeURIComponent(serverId)}`, { method: 'DELETE' }),
  getSkills: () => apiJson<{ skills?: SharedSkillSummary[] }>('/api/skills'),
  getMcpServers: () =>
    apiJson<{ servers?: McpServerSummary[]; presets?: McpServerPresetSummary[]; config_path?: string }>(
      '/api/mcp-servers',
    ),
  getAgentMemory: (namespace: string) =>
    apiJson<{ entries?: AgentMemoryEntry[] }>(`/api/agent-memory/${encodeURIComponent(namespace)}`),
  searchAgentMemory: (
    namespace: string,
    query: string,
    opts: { kind?: AgentMemoryEntry['kind']; includeProposed?: boolean; limit?: number } = {},
  ) => {
    const qs = new URLSearchParams({ q: query });
    if (opts.kind) qs.set('kind', opts.kind);
    if (opts.includeProposed) qs.set('include_proposed', '1');
    if (opts.limit) qs.set('limit', String(opts.limit));
    return apiJson<{ namespace: string; query: string; hits: AgentMemorySearchHit[] }>(
      `/api/agent-memory/${encodeURIComponent(namespace)}/search?${qs.toString()}`,
    );
  },
  proposeAgentRule: (
    namespace: string,
    payload: { rule: string; entry_key?: string; source?: string; auto_confirm?: boolean },
  ) =>
    apiJson<{ entry: AgentMemoryEntry }>(
      `/api/agent-memory/${encodeURIComponent(namespace)}/rules`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),
  confirmAgentRule: (namespace: string, entryKey: string) =>
    apiJson<{ entry: AgentMemoryEntry }>(
      `/api/agent-memory/${encodeURIComponent(namespace)}/rules/${encodeURIComponent(entryKey)}/confirm`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  putAgentMemory: (
    namespace: string,
    entryKey: string,
    payload: { kind: 'episodic' | 'semantic' | 'cursor' | 'rule'; value: unknown; summary?: string },
  ) =>
    apiJson<{ entry: AgentMemoryEntry }>(
      `/api/agent-memory/${encodeURIComponent(namespace)}/${encodeURIComponent(entryKey)}`,
      { method: 'PUT', body: JSON.stringify(payload) },
    ),
  deleteAgentMemory: (namespace: string, entryKey: string) =>
    apiJson<{ deleted: boolean }>(
      `/api/agent-memory/${encodeURIComponent(namespace)}/${encodeURIComponent(entryKey)}`,
      { method: 'DELETE' },
    ),
  clearAgentMemory: (namespace: string) =>
    apiJson<Record<string, unknown>>(`/api/agent-memory/${encodeURIComponent(namespace)}`, { method: 'DELETE' }),
  createTeam: (body: Record<string, unknown>) =>
    apiJson<{ team: TeamSummary }>('/api/teams', { method: 'POST', body: JSON.stringify(body) }),
  updateTeam: (teamId: string, body: Record<string, unknown>) =>
    apiJson<{ team: TeamSummary }>(`/api/teams/${encodeURIComponent(teamId)}`, { method: 'PUT', body: JSON.stringify(body) }),
  getTeam: (teamId: string) =>
    apiJson<{ team: TeamSummary }>(`/api/teams/${encodeURIComponent(teamId)}`),
  deleteTeam: (teamId: string) =>
    apiJson<Record<string, unknown>>(`/api/teams/${encodeURIComponent(teamId)}`, { method: 'DELETE' }),
  runTeam: (teamId: string, prompt: string) =>
    apiJson<{ teamRun?: { teamRunId?: string; [key: string]: unknown }; [key: string]: unknown }>(`/api/teams/${encodeURIComponent(teamId)}/run`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),
  getTeamRuns: (archived?: boolean) =>
    apiJson<{ runs?: unknown[] }>(`/api/team-runs?limit=100&archived=${archived ? '1' : '0'}`).then((res) => ({ runs: normalizeTeamRunSummaries(res.runs) })),
  updateTeamRunArchived: (runId: string, archived: boolean) =>
    apiJson<{ teamRun: unknown }>(`/api/team-runs/${encodeURIComponent(runId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived }),
    }).then((res) => ({ teamRun: normalizeTeamRunSummary(res.teamRun) })),
  deleteTeamRun: (runId: string) =>
    apiJson<{ deleted?: boolean; [key: string]: unknown }>(`/api/team-runs/${encodeURIComponent(runId)}`, {
      method: 'DELETE',
    }),
  getTeamRun: (runId: string) =>
    apiJson<{ teamRun: unknown }>(`/api/team-runs/${encodeURIComponent(runId)}`).then((res) => ({
      teamRun: normalizeTeamRunSummary(res.teamRun),
    })),
  runArena: (
    teamIds: string[],
    prompt: string,
    options?: {
      rubric?: string[];
      judge_agent_id?: string;
      judge_role_id?: string;
      judge_vendor_hint?: string;
      blinded?: boolean;
      swap_order?: boolean;
      graft?: boolean;
      graft_agent_id?: string;
      graft_role_id?: string;
    },
  ) =>
    apiJson<{ teamRun?: { teamRunId?: string; [key: string]: unknown } }>('/api/team-runs/arena', {
      method: 'POST',
      body: JSON.stringify({
        team_ids: teamIds,
        prompt,
        ...(options?.rubric?.length ? { rubric: options.rubric } : {}),
        ...(options?.judge_agent_id ? { judge_agent_id: options.judge_agent_id } : {}),
        ...(options?.judge_role_id ? { judge_role_id: options.judge_role_id } : {}),
        ...(options?.judge_vendor_hint ? { judge_vendor_hint: options.judge_vendor_hint } : {}),
        ...(typeof options?.blinded === 'boolean' ? { blinded: options.blinded } : {}),
        ...(typeof options?.swap_order === 'boolean' ? { swap_order: options.swap_order } : {}),
        ...(typeof options?.graft === 'boolean' ? { graft: options.graft } : {}),
        ...(options?.graft_agent_id ? { graft_agent_id: options.graft_agent_id } : {}),
        ...(options?.graft_role_id ? { graft_role_id: options.graft_role_id } : {}),
      }),
    }),
  runInterrogate: (
    teamIds: string[],
    intent: string,
    targetDescription: string,
    options?: { rubric?: string[]; workspace?: string },
  ) =>
    apiJson<{ teamRun?: { teamRunId?: string; [key: string]: unknown }; report?: InterrogateReportView }>(
      '/api/team-runs/interrogate',
      {
        method: 'POST',
        body: JSON.stringify({
          team_ids: teamIds,
          intent,
          target_description: targetDescription,
          ...(options?.rubric?.length ? { rubric: options.rubric } : {}),
          ...(options?.workspace ? { workspace: options.workspace } : {}),
        }),
      },
    ),
  pickArenaWinner: (runId: string, winnerTeamId: string, note?: string) =>
    apiJson<Record<string, unknown>>(`/api/team-runs/${encodeURIComponent(runId)}/pick-winner`, {
      method: 'POST',
      body: JSON.stringify({ winner_team_id: winnerTeamId, ...(note?.trim() ? { note: note.trim() } : {}) }),
    }),
  getSchedules: () => apiJson<{ schedules?: ScheduleSummary[] }>('/api/schedules'),
  createSchedule: (body: Record<string, unknown>) =>
    apiJson<{ schedule: ScheduleSummary }>('/api/schedules', { method: 'POST', body: JSON.stringify(body) }),
  updateSchedule: (scheduleId: string, patch: Record<string, unknown>) =>
    apiJson<{ schedule: ScheduleSummary }>(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteSchedule: (scheduleId: string) =>
    apiJson<Record<string, unknown>>(`/api/schedules/${encodeURIComponent(scheduleId)}`, { method: 'DELETE' }),
  triggerSchedule: (scheduleId: string) =>
    apiJson<{ run?: Record<string, unknown>; schedule?: ScheduleSummary }>(`/api/schedules/${encodeURIComponent(scheduleId)}/trigger`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getSchedule: (scheduleId: string) =>
    apiJson<{ schedule?: ScheduleSummary; runs?: Array<Record<string, unknown>> }>(`/api/schedules/${encodeURIComponent(scheduleId)}`),
  resetScheduleCircuit: (scheduleId: string) =>
    apiJson<Record<string, unknown>>(`/api/schedules/${encodeURIComponent(scheduleId)}/reset-circuit`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  validateScheduleCron: (cronExpr: string, timezone?: string) =>
    apiJson<{ valid: boolean; nextRunAt?: string; error?: string }>('/api/schedules/validate-cron', {
      method: 'POST',
      body: JSON.stringify({ cron_expr: cronExpr, timezone: timezone || 'UTC' }),
    }),
  emitScheduleEvent: (eventType: string, payload?: Record<string, unknown>) =>
    apiJson<{ triggeredCount?: number; runs?: Array<Record<string, unknown>> }>('/api/schedules/events', {
      method: 'POST',
      body: JSON.stringify({ event_type: eventType, payload: payload ?? {} }),
    }),
  getOpsAutonomy: () => apiJson<OpsAutonomyView>('/api/ops/autonomy'),
  saveOpsAutonomy: (config: Record<string, unknown>) =>
    apiJson<{ config: OpsAutonomyConfig; saved: boolean }>('/api/ops/autonomy', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
  getOpsAutonomyLedger: (limit = 100) =>
    apiJson<{ items?: OpsLedgerItem[] }>('/api/ops/autonomy/ledger?limit=' + encodeURIComponent(String(limit))),
  getOpsHubConnection: () => apiJson<OpsHubConnectionView>('/api/ops/hub-connection'),
  saveOpsHubConnection: (body: Record<string, unknown>) =>
    apiJson<OpsHubConnectionView>('/api/ops/hub-connection', { method: 'PUT', body: JSON.stringify(body) }),
  testOpsHubConnection: (body?: Record<string, unknown>) =>
    apiJson<OpsHubTestResult>('/api/ops/hub-connection/test', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  getWorkflowRuns: (limit = 25, status?: string, workflowId?: string) =>
    apiJson<{ runs?: WorkflowRunSummary[] }>(
      `/api/workflow-runs?limit=${limit}${status && status !== 'all' ? `&status=${encodeURIComponent(status)}` : ''}${workflowId ? `&workflow_id=${encodeURIComponent(workflowId)}` : ''}`,
    ),
  getWorkflowEvents: (runId: string, limit = 100) =>
    apiJson<{ events?: Array<{ id?: number; eventType?: string; ts?: string; payload?: Record<string, unknown> }> }>(
      `/api/workflow-runs/${encodeURIComponent(runId)}/events?limit=${limit}`,
    ),
  getWorkflowApprovalContext: (runId: string, stageId: string) =>
    apiJson<{ approval?: Record<string, unknown> }>(
      `/api/workflow-runs/${encodeURIComponent(runId)}/stages/${encodeURIComponent(stageId)}/approval-context`,
    ),
  resumeWorkflowRun: (runId: string) =>
    apiJson<{ run: WorkflowRunSummary }>(`/api/workflow-runs/${encodeURIComponent(runId)}/resume`, {
      method: 'POST',
      body: '{}',
    }),
  cancelWorkflowRun: (runId: string) =>
    apiJson<{ run: WorkflowRunSummary }>(`/api/workflow-runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      body: '{}',
    }),
  deleteWorkflowRun: (runId: string) =>
    apiJson<{ deleted: boolean; runId: string; removedEvents?: number; removedArtifacts?: number }>(
      `/api/workflow-runs/${encodeURIComponent(runId)}`,
      { method: 'DELETE' },
    ),
  getWorkflowRunCollaboration: (runId: string) =>
    apiJson<{ blackboard?: unknown; competitions?: unknown; delegations?: unknown }>(
      `/api/workflow-runs/${encodeURIComponent(runId)}/collaboration`,
    ),
  getWorkflowArtifactLineage: (artifactId: string) =>
    apiJson<{ lineage?: unknown }>(`/api/workflow-artifacts/${encodeURIComponent(artifactId)}/lineage`),
  getWorkflowRun: (runId: string) =>
    apiJson<{ run: WorkflowRunSummary }>(`/api/workflow-runs/${encodeURIComponent(runId)}`),
  getWorkflowRunArtifacts: (runId: string) =>
    apiJson<{ artifacts?: WorkflowArtifactRecord[] }>(
      `/api/workflow-runs/${encodeURIComponent(runId)}/artifacts`,
    ),
  getPendingWorkflowApprovals: () =>
    apiJson<{ approvals?: PendingApprovalItem[] }>('/api/workflow-approvals/pending'),
  startWorkflowRun: (workflowId: string, inputs: Record<string, unknown>, version?: string) =>
    apiJson<{ run: WorkflowRunSummary }>(`/api/workflows/${encodeURIComponent(workflowId)}/runs`, {
      method: 'POST',
      body: JSON.stringify({ ...(version ? { version } : {}), inputs }),
    }),
  startChatWorkflowRun: (body: {
    workflow_id: string;
    workflow_name?: string;
    inputs: Record<string, unknown>;
    version?: string;
    thread_id?: string | null;
    title?: string;
    message?: string;
  }) =>
    apiJson<{
      threadId: string;
      run: { runId: string; workflowId: string; status: string };
      messages: Array<Record<string, unknown>>;
    }>('/api/agent-chat/workflow-runs', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  approveWorkflowStage: (
    runId: string,
    stageId: string,
    status: 'approved' | 'rejected',
    note: string,
    options?: { redoStages?: string[]; inputOverrides?: Record<string, unknown>; decisions?: Record<string, unknown> },
  ) =>
    apiJson<{ run: WorkflowRunSummary }>(
      `/api/workflow-runs/${encodeURIComponent(runId)}/stages/${encodeURIComponent(stageId)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({
          status,
          approver_id: 'dashboard-v3-operator',
          note,
          ...(options?.redoStages?.length ? { redo_stages: options.redoStages } : {}),
          ...(options?.inputOverrides ? { input_overrides: options.inputOverrides } : {}),
          ...(options?.decisions ? { decisions: options.decisions } : {}),
        }),
      },
    ),

  getOpenIncidents: () =>
    apiJson<Record<string, unknown>>('/api/incidents?status=open').then((res) => ({ incidents: normalizeOpenIncidentSummaries(res) })),
  getStorageStatus: () => apiJson<StorageStatusSummary>('/api/storage/status'),
  testNode: (nodeId: string) =>
    apiJson<Record<string, unknown>>(`/api/nodes/${encodeURIComponent(nodeId)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  resetNodeCircuit: (nodeId: string) =>
    apiJson<Record<string, unknown>>(`/api/nodes/${encodeURIComponent(nodeId)}/circuit-reset`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  checkLatestRelease: () =>
    apiJson<unknown>('/api/system/release/check?refresh=1').then((res) => normalizeReleaseCheckPayload(res) as unknown as ReleaseCheckResult),
  getUpgradeStatus: (jobId?: string) =>
    apiJson<{ job?: UpgradeJobStatus | null; is_hub_node?: boolean; upgrade_mode?: string; proxy_hub_url?: string | null }>(
      jobId ? `/api/system/upgrade/status?job_id=${encodeURIComponent(jobId)}` : '/api/system/upgrade/status',
      undefined,
      8000,
    ),
  listUpgradeJobs: (limit = 20) =>
    apiJson<{ jobs?: UpgradeJobStatus[]; is_hub_node?: boolean; upgrade_mode?: string; proxy_hub_url?: string | null }>(
      `/api/system/upgrade/jobs?limit=${encodeURIComponent(String(limit))}`,
      undefined,
      8000,
    ),
  cancelUpgrade: () =>
    apiJson<{ cancelled: boolean; reason: string | null; job: UpgradeJobStatus }>(
      '/api/system/upgrade/cancel',
      { method: 'POST', body: JSON.stringify({}) },
      15000,
    ),
  runSystemUpgrade: (body: {
    scope: 'nodes' | 'hub' | 'all';
    target_tag?: string;
    target_nodes?: string[];
    dry_run?: boolean;
    confirm?: boolean;
    continue_on_node_failure?: boolean;
    force?: boolean;
    restart_hub_services?: boolean;
  }) =>
    apiJson<{ dry_run?: boolean; plan?: Record<string, unknown>; job?: UpgradeJobStatus; upgrade_mode?: string; proxy_hub_url?: string | null }>('/api/system/upgrade', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getOnboardingStatus: (opts?: { scanLocal?: boolean; probe?: boolean }) => {
    const params = new URLSearchParams();
    if (opts?.scanLocal === false) params.set('scan_local', '0');
    if (opts?.probe === false) params.set('probe', '0');
    const qs = params.toString();
    return apiJson<OnboardingStatusSnapshot>(`/api/onboarding/status${qs ? `?${qs}` : ''}`);
  },
  runOnboardingQuickSetup: (body: OnboardingQuickSetupRequest) =>
    apiJson<OnboardingQuickSetupResponse>('/api/onboarding/quick-setup', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  enableKeylessWebSearch: () =>
    apiJson<EnableKeylessWebSearchResponse>('/api/onboarding/enable-web-search', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  getBackends: (probe?: boolean) =>
    apiJson<{
      backends?: BackendSummary[];
      capability_bindings?: Record<string, CapabilityBindingView>;
      allow_cloud_for_builtin_roles?: boolean;
      reasoning_budget?: ReasoningBudgetPreset;
      role_policy_overrides?: Record<string, string>;
      available_drivers?: string[];
      config_path?: string;
      pool_health?: { keys?: KeyHealthSnapshotView[]; models?: ModelHealthSnapshotView[] };
      builtin_roles?: Array<{ id: string; name?: string; capability?: string | null; data_policy?: string }>;
    }>(probe ? '/api/backends?probe=1' : '/api/backends'),
  createBackend: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/backends', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  saveBackend: (name: string, body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>(`/api/backends/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteBackend: (name: string) =>
    apiJson<{ removed?: boolean; fell_back_to_profile?: boolean }>(
      `/api/backends/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),
  saveBackendConfig: (body: {
    allow_cloud_for_builtin_roles?: boolean;
    reasoning_budget?: ReasoningBudgetPreset;
    capability_bindings?: Record<string, unknown>;
  }) =>
    apiJson<Record<string, unknown>>('/api/backends/config', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  testBackend: (name: string): Promise<BackendTestResult> =>
    apiJsonResult<BackendTestResult>(`/api/backends/${encodeURIComponent(name)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  testBackendDraft: (body: Record<string, unknown>): Promise<BackendTestResult> =>
    apiJsonResult<BackendTestResult>('/api/backends/test', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  probeBackendModels: (name: string, modelId?: string) =>
    apiJson<{
      summary?: {
        probed?: number;
        results?: Array<{ model_id?: string; status?: string; latency_ms?: number | null }>;
      };
      pool_health?: { keys?: KeyHealthSnapshotView[]; models?: ModelHealthSnapshotView[] };
    }>(`/api/backends/${encodeURIComponent(name)}/models/probe`, {
      method: 'POST',
      body: JSON.stringify(modelId ? { model_id: modelId, force: true, check_tools: true } : { force: true, check_tools: true }),
    }),
  setBackendModelEnabled: (name: string, modelId: string, enabled: boolean) =>
    apiJson<Record<string, unknown>>(
      `/api/backends/${encodeURIComponent(name)}/models/${encodeURIComponent(modelId)}`,
      { method: 'PATCH', body: JSON.stringify({ enabled }) },
    ),
  setBackendKeyEnabled: (name: string, keyId: string, enabled: boolean) =>
    apiJson<Record<string, unknown>>(
      `/api/backends/${encodeURIComponent(name)}/keys/${encodeURIComponent(keyId)}`,
      { method: 'PATCH', body: JSON.stringify({ enabled }) },
    ),
  getWorkers: () =>
    apiJson<{
      workers?: WorkerSummary[];
      pi?: Record<string, unknown>;
      presets?: WorkerPresetSummary[];
      config_path?: string;
    }>('/api/workers'),
  saveWorker: (id: string, body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>(`/api/workers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  patchWorkerEnabled: (id: string, enabled: boolean) =>
    apiJson<Record<string, unknown>>(`/api/workers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled }),
    }),
  deleteWorker: (id: string) =>
    apiJson<Record<string, unknown>>(`/api/workers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  bindWorker: (id: string, body: { groups: string[]; roles: string[]; set_default: boolean; unbind: boolean }) =>
    apiJson<{ updated_groups?: Array<{ id: string }>; updated_roles?: Array<{ id: string }> }>(
      `/api/workers/${encodeURIComponent(id)}/bind`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  testWorker: (id: string, options?: { live?: boolean }) =>
    apiJsonResult<Record<string, unknown>>(`/api/workers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify(options?.live ? { live: true } : {}),
    }),
  createWorkerAssistant: (id: string) =>
    apiJson<{
      ok: boolean;
      agentId?: string;
      workerId?: string;
      roleId?: string;
      alreadyExists?: boolean;
      messageZh?: string;
      messageEn?: string;
      error?: string;
    }>(`/api/workers/${encodeURIComponent(id)}/create-assistant`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  testMcpServer: (id: string) =>
    apiJsonResult<Record<string, unknown>>(`/api/mcp-servers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  listTasks: (query = '?limit=100') => apiJson<{ tasks?: TaskSummary[] }>(`/api/tasks${query}`),
  getTaskDetail: (runId: string) =>
    apiJson<{ task?: TaskSummary; events?: Array<Record<string, unknown>> }>(`/api/tasks/${encodeURIComponent(runId)}`),
  getTaskEvents: (runId: string, limit = 300) =>
    apiJson<{ events?: Array<{ id: number; ts: string; eventType: string; payload: Record<string, unknown> }> }>(
      `/api/tasks/${encodeURIComponent(runId)}/events?limit=${limit}`,
    ),
  cancelTask: (runId: string) =>
    apiJson<{ task?: TaskSummary }>(`/api/tasks/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
  requestTaskReview: (runId: string) =>
    apiJson<{ review_task?: TaskSummary }>(`/api/tasks/${encodeURIComponent(runId)}/review`, { method: 'POST', body: JSON.stringify({}) }),
  getTaskArtifactText: (runId: string, name: string, maxBytes = 65536) =>
    apiJson<{ content?: string; text?: string; truncated?: boolean }>(
      `/api/tasks/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(name)}?max_bytes=${maxBytes}`,
    ),
  dispatchTask: (body: Record<string, unknown>) =>
    apiJson<{ task?: { run_id?: string; [k: string]: unknown } }>('/api/dispatch', {
      method: 'POST', body: JSON.stringify(body),
    }),
  listSessions: (query = '') =>
    apiJson<{ sessions?: SessionRecordView[]; current_node_id?: string; node_filter?: string }>(`/api/sessions${query}`),
  createSession: (body: Record<string, unknown>) =>
    apiJson<{ session?: SessionRecordView }>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),
  getSessionTimeline: (id: string, opts?: { limit?: number; offset?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.limit !== undefined) qs.set('limit', String(opts.limit));
    if (opts?.offset !== undefined) qs.set('offset', String(opts.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiJson<{
      session: SessionRecordView;
      turns: SessionTurnView[];
      total?: number;
      limit?: number;
      offset?: number;
      has_more?: boolean;
    }>(`/api/sessions/${encodeURIComponent(id)}/timeline${suffix}`);
  },
  updateSession: (id: string, patch: Record<string, unknown>) =>
    apiJson<{ session?: SessionRecordView }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify(patch),
    }),
  promoteSession: (id: string, body: Record<string, unknown>) =>
    apiJson<{ session?: SessionRecordView; project?: ProjectSummary }>(`/api/sessions/${encodeURIComponent(id)}/promote`, {
      method: 'POST', body: JSON.stringify(body),
    }),
  dispatchInSession: (id: string, body: Record<string, unknown>) =>
    apiJson<{ session?: SessionRecordView; task?: TaskSummary }>(`/api/sessions/${encodeURIComponent(id)}/dispatch`, {
      method: 'POST', body: JSON.stringify(body),
    }),
  getSessionDeletionPreview: (id: string, mode: 'cleanup' | 'all') =>
    apiJson<SessionDeletionPreviewView>(
      `/api/sessions/${encodeURIComponent(id)}/deletion-preview?mode=${mode === 'all' ? 'all' : 'cleanup'}`,
    ),
  deleteSessionData: (id: string, mode: 'cleanup' | 'all', includeChat = false) =>
    apiJson<SessionDeletionResultView>(
      `/api/sessions/${encodeURIComponent(id)}?mode=${mode === 'all' ? 'all' : 'cleanup'}${includeChat ? '&include_chat=1' : ''}`,
      { method: 'DELETE' },
    ),
  listProjects: (includeArchived = true) =>
    apiJson<{ projects?: ProjectSummary[]; projects_dir?: string; local_node_id?: string; allowed_workspaces?: string[] }>(
      `/api/projects${includeArchived ? '?all=1' : ''}`,
    ).then((res) => ({ ...res, projects: normalizeProjectSummaries(res.projects) })),
  getProject: (id: string) =>
    apiJson<{ project: ProjectSummary }>(`/api/projects/${encodeURIComponent(id)}`).then((res) => ({
      ...res,
      project: res.project ? normalizeProjectSummary(res.project as unknown as Record<string, unknown>) : res.project,
    })),
  saveProject: (body: Record<string, unknown>) =>
    apiJson<{ project: ProjectSummary }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  updateProject: (id: string, body: Record<string, unknown>) =>
    apiJson<{ project: ProjectSummary }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify(body),
    }),
  deleteProject: (id: string, deleteFiles = false) =>
    apiJson<{ deleted?: boolean }>(`/api/projects/${encodeURIComponent(id)}${deleteFiles ? '?delete_files=1' : ''}`, {
      method: 'DELETE',
    }),
  getProjectVerification: (id: string) =>
    apiJson<{
      project_id: string;
      verification: ProjectVerificationSpecView | null;
      audit: VerificationSpecAuditView | null;
    }>(`/api/projects/${encodeURIComponent(id)}/verification`),
  saveProjectVerification: (id: string, verification: ProjectVerificationSpecView) =>
    apiJson<{
      project_id: string;
      verification: ProjectVerificationSpecView;
      audit: VerificationSpecAuditView;
    }>(`/api/projects/${encodeURIComponent(id)}/verification`, {
      method: 'PUT',
      body: JSON.stringify({ verification }),
    }),
  scaffoldProjectVerification: (id: string, persist = false) =>
    apiJson<{
      project_id: string;
      verification: ProjectVerificationSpecView;
      audit: VerificationSpecAuditView;
      persisted: boolean;
    }>(`/api/projects/${encodeURIComponent(id)}/verification/scaffold`, {
      method: 'POST',
      body: JSON.stringify({ persist }),
    }),
  getProjectExtensions: (id: string) =>
    apiJson<ProjectExtensionsView>(`/api/projects/${encodeURIComponent(id)}/extensions`),
  scaffoldProjectExtensions: (id: string) =>
    apiJson<ProjectExtensionsScaffoldResult>(`/api/projects/${encodeURIComponent(id)}/extensions/scaffold`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  saveNode: (id: string, body: Record<string, unknown>) =>
    apiJson<{ node?: Record<string, unknown> }>(`/api/nodes/${encodeURIComponent(id)}`, {
      method: 'PUT', body: JSON.stringify(body),
    }),
  patchNodeEnabled: (id: string, enabled: boolean) =>
    apiJson<{ node?: Record<string, unknown> }>(`/api/nodes/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: JSON.stringify({ enabled }),
    }),
  deleteNode: (id: string) =>
    apiJson<Record<string, unknown>>(`/api/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getGatewayClients: () => apiJson<{ clients?: Array<Record<string, unknown>> }>('/api/gateway/clients'),
  createGatewayClient: (body: { name?: string; read_only?: boolean }) =>
    apiJson<Record<string, unknown>>('/api/gateway/clients', { method: 'POST', body: JSON.stringify(body) }),
  deleteGatewayClient: (clientId: string) =>
    apiJson<{ revoked?: boolean; client_id?: string }>(`/api/gateway/clients/${encodeURIComponent(clientId)}`, { method: 'DELETE' }),
  createGatewayPair: (body: { read_only: boolean; ttl_seconds?: number }) =>
    apiJson<{ code?: string; read_only?: boolean; platform_operator?: boolean; expires_at?: string; ttl_seconds?: number }>(
      '/api/gateway/pair', { method: 'POST', body: JSON.stringify(body) },
    ),
  rotateGatewayToken: () =>
    apiJson<{ master_token?: string; node_id?: string }>('/api/gateway/rotate-token', { method: 'POST', body: JSON.stringify({}) }),
  getHygiene: () => apiJson<Record<string, unknown>>('/api/hygiene'),
  getFleetContext: (opts?: { nodeId?: string; refresh?: boolean }) => {
    const params: string[] = [];
    if (opts?.nodeId) params.push(`node_id=${encodeURIComponent(opts.nodeId)}`);
    if (opts?.refresh) params.push('refresh=1');
    return apiJson<Record<string, unknown>>(`/api/fleet/context${params.length ? `?${params.join('&')}` : ''}`);
  },
  getFleetVerify: (refresh = true) =>
    apiJson<Record<string, unknown>>(`/api/fleet/verify${refresh ? '' : '?refresh=0'}`),
  getFleetSyncPlan: (opts?: { ref?: string; includeDev?: boolean }) => {
    const params: string[] = [];
    if (opts?.ref) params.push(`ref=${encodeURIComponent(opts.ref)}`);
    if (opts?.includeDev) params.push('include_dev=1');
    return apiJson<{
      mode?: string;
      plan?: ({ ref?: string; targets?: Array<Record<string, unknown>>; skipped?: Array<Record<string, unknown>> } & Record<string, unknown>);
    }>(`/api/fleet/sync/plan${params.length ? `?${params.join('&')}` : ''}`);
  },
  getCapabilitySnapshot: (nodeId?: string) =>
    apiJson<Record<string, unknown>>(`/api/capabilities/snapshot${nodeId ? `?node_id=${encodeURIComponent(nodeId)}` : ''}`),
  getFederatedCapabilities: (limit?: number) =>
    apiJson<Record<string, unknown>>(`/api/capabilities/federated${limit ? `?limit=${encodeURIComponent(String(limit))}` : ''}`),
  previewCapabilityMatch: (body: Record<string, unknown>) =>
    apiJson<Record<string, unknown>>('/api/capabilities/match', { method: 'POST', body: JSON.stringify(body) }),
  getIncidents: (query = '') => apiJson<Record<string, unknown>>(`/api/incidents${query}`),
  getIncidentDetail: (id: number) => apiJson<IncidentDetailView>(`/api/incidents/${encodeURIComponent(String(id))}`),
  getMetricDefinitions: () => apiJson<{ definitions?: MetricDefinitionView[] }>('/api/metrics/definitions'),
  getLatestMetrics: (query = '?limit=500') =>
    apiJson<{ samples?: StoredMetricSampleView[]; node_id?: string; [k: string]: unknown }>(`/api/metrics/latest${query}`),
  getFederatedMetrics: (query = '?limit=500') =>
    apiJson<{ samples?: StoredMetricSampleView[]; node_id?: string; [k: string]: unknown }>(`/api/metrics/federated${query}`),
  getMetricSamples: (query = '?limit=500') =>
    apiJson<{ samples?: StoredMetricSampleView[]; next_after_id?: number; has_more?: boolean }>(`/api/metrics${query}`),
  getScalingRecommendations: () => apiJson<Record<string, unknown>>('/api/scaling/recommendations'),
  getStoragePlan: () => apiJson<Record<string, unknown>>('/api/storage/plan'),
  getStorageGrowth: (query = '') => apiJson<Record<string, unknown>>(`/api/storage/growth${query}`),
  getStorageQuarantine: () =>
    apiJson<{
      jobs?: Array<{
        jobId: string;
        createdAt: string;
        quarantineUntil: string;
        status: string;
        totalEntries: number;
        quarantinedCount: number;
        quarantinedBytes: number;
        expired: boolean;
      }>;
      quarantineDays?: number;
    }>('/api/storage/quarantine'),
  applyStorageRetention: () =>
    apiJson<{ ok: boolean; applied?: Record<string, unknown> }>('/api/storage/retention/apply', {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    }),
  restoreStorageQuarantine: (jobId: string) =>
    apiJson<{ ok: boolean; restored?: { jobId: string; restoredCount: number; failures: Array<{ path: string; error: string }> } }>(
      `/api/storage/quarantine/${encodeURIComponent(jobId)}/restore`,
      { method: 'POST', body: JSON.stringify({ confirm: true }) },
    ),
  createStorageSnapshot: () =>
    apiJson<{ written?: boolean }>('/api/storage/snapshot', { method: 'POST', body: JSON.stringify({}) }),
  getAssets: (query = '') => apiJson<Record<string, unknown>>(`/api/assets${query}`),
  getAssetDuplicates: (query = '?limit=100') => apiJson<Record<string, unknown>>(`/api/assets/duplicates${query}`),
  verifyAssets: (query = '') => apiJson<Record<string, unknown>>(`/api/assets/verify${query}`),
  getFleetStorageStatus: () => apiJson<Record<string, unknown>>('/api/storage/fleet/status'),
  getFleetStoragePlan: () => apiJson<Record<string, unknown>>('/api/storage/fleet/plan'),
  getFleetStorageGrowth: (query = '?days=365&horizonDays=30') => apiJson<Record<string, unknown>>(`/api/storage/fleet/growth${query}`),
  evaluateFleetStorageAlerts: () =>
    apiJson<Record<string, unknown>>('/api/storage/fleet/alerts', { method: 'POST', body: JSON.stringify({}) }),
  getGateway: () => apiJson<Record<string, unknown>>('/api/gateway'),
  createProject: (body: { id: string; name?: string; title?: string; path: string; action?: string; description?: string; node_id?: string; git_init?: boolean }) =>
    apiJson<Record<string, unknown>>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ ...body, title: body.title ?? body.name }),
    }),

  getChatThreads: (
    mode?: 'active' | 'archived',
    opts?: { limit?: number; offset?: number; targetKind?: 'agent' | 'team' | 'arena'; targetId?: string },
  ) => {
    const params = new URLSearchParams({ limit: String(opts?.limit ?? 200) });
    if (mode === 'archived') params.set('archived', 'only');
    if (opts?.offset !== undefined) params.set('offset', String(opts.offset));
    if (opts?.targetKind) params.set('target_kind', opts.targetKind);
    if (opts?.targetId) params.set('target_id', opts.targetId);
    return apiJson<{ threads?: ChatThreadSummary[] }>(`/api/agent-chat/threads?${params.toString()}`);
  },
  updateChatThread: (threadId: string, body: { title?: string; archived?: boolean; project_id?: string | null }) =>
    apiJson<{ thread: ChatThreadSummary }>(`/api/agent-chat/threads/${encodeURIComponent(threadId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  getChatMessages: (threadId: string, opts?: { limit?: number; beforeId?: number }) => {
    const params = new URLSearchParams({ limit: String(opts?.limit ?? 200) });
    if (opts?.beforeId !== undefined) params.set('before_id', String(opts.beforeId));
    return apiJson<{ messages?: ChatMessageItem[]; hasMore?: boolean; nextBeforeId?: number | null }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}?${params.toString()}`,
    );
  },
  deleteChatThread: (threadId: string, options?: { mode?: 'chat_only' | 'cleanup' | 'all' }) => {
    const params = new URLSearchParams();
    if (options?.mode) params.set('mode', options.mode);
    const qs = params.toString();
    return apiJson<{ deleted: boolean; threadId?: string; mode?: string; taskCount?: number; quarantineJobId?: string | null; quarantinedFileCount?: number }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}${qs ? `?${qs}` : ''}`,
      { method: 'DELETE' },
    );
  },
  getChatThreadDeletionPreview: (threadId: string, mode: 'chat_only' | 'cleanup' | 'all' = 'cleanup') =>
    apiJson<ChatThreadDeletionPreviewView>(`/api/agent-chat/threads/${encodeURIComponent(threadId)}/deletion-preview?mode=${mode}`),
  cancelChatThreadTasks: (threadId: string) =>
    apiJson<{ cancelled: number }>(`/api/agent-chat/threads/${encodeURIComponent(threadId)}/cancel-tasks`, { method: 'POST' }),
  getSubagentProposals: (threadId: string) =>
    apiJson<{ proposals?: SubagentProposalView[] }>(`/api/agent-chat/subagent-proposals?thread_id=${encodeURIComponent(threadId)}`),
  decideSubagentProposal: (proposalId: string, body: { decision: 'approve' | 'inline' | 'cancel'; selected_item_ids?: string[]; remember_session?: boolean }) =>
    apiJson<{ proposal: SubagentProposalView; started: boolean }>(
      `/api/agent-chat/subagent-proposals/${encodeURIComponent(proposalId)}/decision`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  getThreadSubagentGrants: (threadId: string) =>
    apiJson<{ grants?: Array<{ kind: string; category: string; createdAt: string; expiresAt: string }> }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/subagent-grants`,
    ),
  clearThreadSubagentGrants: (threadId: string) =>
    apiJson<{ cleared: number }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/subagent-grants`,
      { method: 'DELETE' },
    ),
  getGroupConfig: (threadId: string) =>
    apiJson<{ group: import('../features/chat/group-chat-model').GroupConfigView }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/group`,
      undefined,
      8000,
    ),
  saveGroupConfig: (
    threadId: string,
    body: {
      members?: Array<Record<string, unknown>>;
      policy?: string;
      discussion_rounds?: number;
      budget?: { maxWallClockMs?: number; maxTotalTokens?: number; earlyStopOnConvergence?: boolean } | null;
      sync_to_team?: boolean;
    },
  ) =>
    apiJson<{ group: import('../features/chat/group-chat-model').GroupConfigView }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/group`,
      { method: 'PUT', body: JSON.stringify(body) },
      15000,
    ),
  sendGroupMessage: (body: {
    thread_id?: string;
    team_id: string;
    message: string;
    attachments?: ChatInputAttachmentPayload[];
    mention_member_ids?: string[];
    policy?: string;
    members?: Array<Record<string, unknown>>;
    workspace?: string;
    target_node?: string;
  }) =>
    apiJson<{ threadId: string; turnId: string; status: string }>(
      '/api/agent-chat/group/send',
      { method: 'POST', body: JSON.stringify(body) },
      30000,
    ),
  cancelGroupTurn: (turnId: string) =>
    apiJson<{ cancelled?: boolean }>(`/api/agent-chat/group/turns/${encodeURIComponent(turnId)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    }, 10000),
  steerGroupTurn: (threadId: string, instruction: string) =>
    apiJson<{ ok: boolean; queuedCount: number; turnId: string }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/group/steer`,
      { method: 'POST', body: JSON.stringify({ instruction }) },
      10000,
    ),
  distillThreadToWorkflow: (threadId: string, opts: { save_draft?: boolean; workflow_id?: string; name?: string } = {}) =>
    apiJson<{
      workflowId: string;
      extractedStepCount: number;
      sourceKind: string;
      draft: WorkflowDefinitionDoc;
      savedDraft?: { saved: boolean; version?: string; error?: string };
    }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/distill-workflow`,
      { method: 'POST', body: JSON.stringify(opts) },
      15000,
    ),
  getThreadAnalytics: (threadId: string) =>
    apiJson<{ ledger: ThreadAnalyticsLedger }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/analytics`,
      undefined,
      8000,
    ),
  getThreadContextStats: (threadId: string) =>
    apiJson<{ threadId: string; contextStats: ThreadContextStatsView }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/context-stats`,
      undefined,
      8000,
    ),
  compactChatThread: (threadId: string, keepRecent = 4) =>
    apiJson<{
      threadId: string;
      stats: ThreadContextStatsView;
      compactedCount: number;
      keptRecentCount: number;
      savedTokens: number;
    }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/compact`,
      { method: 'POST', body: JSON.stringify({ keep_recent: keepRecent }) },
      12000,
    ),
  forkChatThread: (threadId: string, upToMessageId?: number) =>
    apiJson<{ threadId: string; title: string; copiedCount: number }>(
      `/api/agent-chat/threads/${encodeURIComponent(threadId)}/fork`,
      { method: 'POST', body: JSON.stringify(upToMessageId !== undefined ? { up_to_message_id: upToMessageId } : {}) },
      12000,
    ),
  getTaskTimeline: (runId: string) =>
    apiJson<{ timeline: TaskTraceTimelineView }>(
      `/api/tasks/${encodeURIComponent(runId)}/timeline`,
      undefined,
      8000,
    ),
  listEvalSuites: () =>
    apiJson<{ suites: Array<Record<string, unknown>> }>('/api/evals/suites', undefined, 8000),
  captureThreadToEval: (
    suiteId: string,
    body: { thread_id: string; suite_name?: string; title?: string; must_contain?: string[] },
  ) =>
    apiJson<{ suite: Record<string, unknown>; capturedCase: Record<string, unknown> }>(
      `/api/evals/suites/${encodeURIComponent(suiteId)}/capture-thread`,
      { method: 'POST', body: JSON.stringify(body) },
      12000,
    ),
  runEvalSuite: (
    suiteId: string,
    body: { label?: string; max_cases?: number; wait_seconds?: number; target_node?: string } = {},
  ) =>
    apiJson<{ report: Record<string, unknown>; comparison?: Record<string, unknown> }>(
      `/api/evals/suites/${encodeURIComponent(suiteId)}/run`,
      { method: 'POST', body: JSON.stringify(body) },
      180000,
    ),
  listEvalSuiteRuns: (suiteId: string) =>
    apiJson<{ suiteId: string; runs: Array<Record<string, unknown>> }>(
      `/api/evals/suites/${encodeURIComponent(suiteId)}/runs`,
      undefined,
      8000,
    ),

  sendChatMessage: (payload: {
    thread_id?: string;
    target_kind: 'agent' | 'team' | 'arena';
    target_id?: string;
    team_ids?: string[];
    message: string;
    attachments?: ChatInputAttachmentPayload[];
    target_node?: string;
    workspace?: string;
    allow_runtime_delegation?: boolean;
    subagent_policy?: 'auto_review' | 'always_ask' | 'auto_all';
    reasoning_mode?: 'off' | 'low' | 'medium' | 'high';
  }) =>
    apiJson<{
      thread_id?: string;
      threadId?: string;
      thread?: { threadId?: string };
      message?: ChatMessageItem;
      reply?: ChatMessageItem;
      child_runs?: ChatMessageItem['child_runs'];
    }>('/api/agent-chat/send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
