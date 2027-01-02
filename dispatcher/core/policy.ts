import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DispatchRequest, InferenceBackend, PermissionTier, RoleDefinition } from './types.js';

export const TOOL_PERMISSION_LEVELS: Readonly<Record<PermissionTier, number>> = {
  read: 0,
  write: 1,
  execute: 2,
  deploy: 3,
  admin: 4,
};

/** Required minimum permission for each built-in deterministic tool. Unknown tools are denied. */
export const DETERMINISTIC_TOOL_PERMISSIONS: Readonly<Record<string, PermissionTier>> = {
  repo_snapshot: 'read',
  rg_search: 'read',
  git_diff_bundle: 'read',
  local_rag_retrieve: 'read',
  office_extract: 'read',
  fs_list: 'read',
  fs_read: 'read',
  fs_find: 'read',
  sys_info: 'read',
  custom_tool_list: 'read',
  custom_tool_get: 'read',
  office_create_docx: 'write',
  office_create_xlsx: 'write',
  office_create_pptx: 'write',
  fs_write: 'write',
  fs_edit: 'write',
  fs_mkdir: 'write',
  custom_tool_create: 'write',
  shell_exec: 'execute',
  // Custom scripts are syntax-checked, output-redacted, and bounded like shell_exec;
  // execute-tier roles manage the full create -> run -> delete lifecycle consistently.
  custom_tool_run: 'execute',
  custom_tool_delete: 'execute',
  // Network operations are fixed-purpose tools; no arbitrary shell or SSH command is exposed.
  ops_node_health: 'read',
  ops_node_inventory: 'deploy',
  ops_deploy_preflight: 'deploy',
  ops_node_migrate_layout: 'deploy',
  ops_deploy_release: 'deploy',
  // P44 fleet-ops deterministic tools (local-direct or Hub-client via opsRuntime).
  ops_fleet_snapshot: 'read',
  ops_fleet_preflight: 'read',
  ops_node_diagnostics: 'read',
  ops_hub_cache_audit: 'read',
  ops_hygiene_preflight: 'read',
  ops_hygiene_plan: 'read',
  ops_release_dry_run: 'read',
  ops_suggest_action: 'read',
  ops_policy_evaluate: 'read',
  // Mutating remediation; still requires policy auto or persisted workflow
  // approval proof verified inside opsRuntime before anything executes.
  ops_remediate: 'execute',
  // Zero-model host inspect/apply tool for ops.host-change (apply requires persisted approval).
  ops_host_shell: 'execute',
};

export function assertToolPermission(
  toolName: string,
  grantedTier: PermissionTier | undefined,
  stage: 'dispatch_admission' | 'execution',
): PermissionTier {
  const requiredTier = DETERMINISTIC_TOOL_PERMISSIONS[toolName];
  if (!requiredTier) {
    throw new PolicyViolationError(
      'tool_permission_unknown',
      `Tool '${toolName}' has no registered permission tier; refusing ${stage}`,
      [toolName],
    );
  }
  const effectiveGrant = grantedTier ?? 'read';
  const grantedLevel = TOOL_PERMISSION_LEVELS[effectiveGrant];
  if (grantedLevel === undefined || grantedLevel < TOOL_PERMISSION_LEVELS[requiredTier]) {
    throw new PolicyViolationError(
      'permission_denied',
      `Role permission tier '${effectiveGrant}' cannot use '${toolName}' (requires '${requiredTier}' at ${stage})`,
      [toolName, requiredTier, effectiveGrant, stage],
    );
  }
  return requiredTier;
}

const ADMIN_SHELL_PATTERNS: RegExp[] = [
  /\b(?:sudo|su)(?:\s|$)/i,
  /\b(?:apt|apt-get)\s+(?:install|remove|purge|upgrade|full-upgrade)\b/i,
  // Block system-wide service control at execute/deploy tiers while permitting user-level `systemctl --user`.
  /\bsystemctl\s+(?!--user\b)(?:-[^\s]+\s+)*(?:start|stop|restart|reload|enable|disable|mask|unmask)\b/i,
  /\b(?:useradd|usermod|userdel|passwd)\b/i,
  /\b(?:mount|umount)\b/i,
  /\b(?:ufw|iptables|ip6tables|nft)\b/i,
  /\b(?:ssh|scp|sftp)\b/i,
];

const DEPLOY_SHELL_PATTERNS: RegExp[] = [
  /\b(?:npm|pnpm|yarn)\b[^;&|]*\b(?:deploy|release|publish|ship)\b/i,
  /\bvercel(?:\s|$)/i,
  /\b(?:netlify|wrangler|fly|railway)\b[^;&|]*\b(?:deploy|publish|release|up)\b/i,
  /\b(?:bash|sh|zsh|node|python(?:3)?|ruby|perl)\s+(?:-[^\s]+\s+)*(?:[^\s;&|]*\/)?(?:deploy|release|publish)(?:[-_.][^\s;&|]*)?(?:\s|$)/i,
  /\b(?:make|just|task)\s+(?:deploy|release|publish)\b/i,
  /\bkubectl\b[^;&|]*\b(?:create|apply|replace|delete|rollout)\b/i,
  /\bhelm\b[^;&|]*\b(?:upgrade|install|uninstall)\b/i,
  /\bterraform\b[^;&|]*\b(?:apply|destroy)\b/i,
  /\bpulumi\b[^;&|]*\b(?:up|destroy)\b/i,
  /\bdocker\b[^;&|]*\bpush\b/i,
  /\bgh\s+release\s+(?:create|upload)\b/i,
  /\bansible-playbook\b/i,
  /\bgcloud\s+run\s+deploy\b/i,
  /\baws\s+(?:cloudformation\s+deploy|ecs\s+update-service|lambda\s+update-function-code)\b/i,
];

const EXTERNAL_MUTATING_CURL_PATTERN = /\bcurl\b[^;&|]*\s(?:-X|--request)\s*(?:POST|PUT|PATCH|DELETE)\b/i;
const LOOPBACK_URL_PATTERN = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|\s|$|["'])/i;
const ANY_HTTP_URL_PATTERN = /https?:\/\/[^\s"'`]+/gi;

function isExternalMutatingCurl(command: string): boolean {
  if (!EXTERNAL_MUTATING_CURL_PATTERN.test(command)) return false;
  const urls = command.match(ANY_HTTP_URL_PATTERN);
  if (!urls || urls.length === 0) return true;
  return urls.some((url) => !LOOPBACK_URL_PATTERN.test(url));
}

/** Truly destructive commands that remain blocked even in personal trust_mode. */
const DESTRUCTIVE_SHELL_PATTERNS: RegExp[] = [
  /\brm\s+(?:-[a-z]*[rf][a-z]*\s+)+(?:\/(?:\*|\s|$)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdd\b[^;&|]*\bof=\/dev\//i,
  /\b(?:shutdown|reboot|poweroff|halt)\b/i,
  /\binit\s+[06]\b/i,
  /\b(?:userdel|usermod|passwd)\b/i,
  /:\(\)\s*\{/,
];

export interface ShellPolicyOptions {
  trustMode?: 'personal' | 'team';
  extraAllowPatterns?: string[];
  extraDenyPatterns?: string[];
}

function compileUserPatterns(patterns?: string[]): RegExp[] {
  if (!patterns || patterns.length === 0) return [];
  const compiled: RegExp[] = [];
  for (const raw of patterns) {
    try {
      compiled.push(new RegExp(raw, 'i'));
    } catch {
      // Ignore malformed user regex patterns rather than crashing dispatch
    }
  }
  return compiled;
}

/** Applies command-level escalation in addition to the shell_exec execute grant. */
export function assertShellCommandPermission(
  command: string,
  grantedTier: PermissionTier | undefined,
  stage: 'dispatch_admission' | 'execution',
  shellPolicy?: ShellPolicyOptions,
): PermissionTier {
  const effectiveGrant = grantedTier ?? 'read';
  const grantedLevel = TOOL_PERMISSION_LEVELS[effectiveGrant];
  const extraDeny = compileUserPatterns(shellPolicy?.extraDenyPatterns);
  const extraAllow = compileUserPatterns(shellPolicy?.extraAllowPatterns);

  let requiredTier: PermissionTier;
  if (extraDeny.some((p) => p.test(command)) || DESTRUCTIVE_SHELL_PATTERNS.some((p) => p.test(command))) {
    requiredTier = 'admin';
  } else if (shellPolicy?.trustMode === 'personal') {
    requiredTier = 'execute';
  } else if (extraAllow.some((p) => p.test(command))) {
    requiredTier = 'execute';
  } else {
    requiredTier = ADMIN_SHELL_PATTERNS.some((pattern) => pattern.test(command))
      ? 'admin'
      : DEPLOY_SHELL_PATTERNS.some((pattern) => pattern.test(command)) || isExternalMutatingCurl(command)
        ? 'deploy'
        : 'execute';
  }

  if (grantedLevel === undefined || grantedLevel < TOOL_PERMISSION_LEVELS[requiredTier]) {
    throw new PolicyViolationError(
      'permission_denied',
      `Shell command requires '${requiredTier}' permission but role has '${effectiveGrant}' at ${stage}`,
      ['shell_exec', requiredTier, effectiveGrant, stage],
    );
  }
  return requiredTier;
}

/** Deterministic local tools safe for auto-execution under auto_review delegation (no shell, no mutation). */
export const AUTO_READ_ONLY_TOOL_WORKER_TOOLS: ReadonlySet<string> = new Set([
  'repo_snapshot',
  'rg_search',
  'git_diff_bundle',
  'local_rag_retrieve',
  'fs_list',
  'fs_read',
  'fs_find',
  'sys_info',
  'office_extract',
  'custom_tool_list',
  'custom_tool_get',
]);

export const MUTATING_DETERMINISTIC_TOOLS = new Set([
  'office_create_docx',
  'office_create_xlsx',
  'office_create_pptx',
  'fs_write',
  'fs_edit',
  'fs_mkdir',
  'shell_exec',
  'custom_tool_create',
  'custom_tool_run',
  'custom_tool_delete',
  'ops_node_migrate_layout',
  'ops_deploy_release',
  'ops_remediate',
  'ops_host_shell',
]);

export class PolicyViolationError extends Error {
  public readonly code: string;
  public readonly violations: string[];

  constructor(code: string, message: string, violations: string[] = []) {
    super(message);
    this.name = 'PolicyViolationError';
    this.code = code;
    this.violations = violations;
  }
}

const ALLOWED_TOP_LEVEL_FIELDS = new Set([
  'role',
  'task',
  'agent_id',
  'agent_version',
  'agent_requirements',
  'task_difficulty',
  'project',
  'target_node',
  'inputs',
  'constraints',
  'timeout_seconds',
  'max_turns',
  'wait_seconds',
  'batch_id',
  'task_contract',
  'reasoning_mode',
]);

const ALLOWED_INPUT_FIELDS = new Set([
  'workspace',
  'base_revision',
  'paths',
  'inline_images',
  'tool',
  'tool_args',
  'extra',
]);

const ALLOWED_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_INLINE_IMAGES = 5;
const MAX_INLINE_IMAGE_B64_CHARS = Math.ceil((4 * 1024 * 1024 * 4) / 3) + 16;

const ALLOWED_CONSTRAINT_FIELDS = new Set(['max_findings', 'focus', 'notes', 'worker', 'network_scope']);
const CONSTRAINT_WORKER_REF_RE =
  /^(?:builtin:(?:pi|pi_worker|generic_agent|tool_worker|hybrid_two_stage)|[a-z][a-z0-9_-]{0,47})$/;

const FORBIDDEN_OVERRIDE_KEYS = new Set([
  'systemprompt',
  'system_prompt',
  'soul',
  'skills',
  'skill_mode',
  'tools',
  'mcp_tools',
  'mcp_servers',
  'model',
  'model_id',
  'adapter',
  'worker_id',
  'capability',
  'data_policy',
  'workdir',
  'sandbox',
  'sandbox_profile',
  'write_access',
  'backend',
  'base_url',
  'allow_nested_subagents',
  'pre_pipeline',
  'post_pipeline',
  'result_schema',
]);

function scanForbiddenKeys(obj: unknown, prefix: string, hits: string[]): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      scanForbiddenKeys(obj[i], `${prefix}[${i}]`, hits);
    }
    return;
  }
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const normalized = key.toLowerCase();
    const fullPath = prefix ? `${prefix}.${key}` : key;
    // inputs.tool_args carries deterministic tool business arguments (e.g. file payloads,
    // custom tool input_schema properties like "model"/"base_url"); never treat them as role overrides.
    // agent_requirements is independently validated by its strict schema before Agent/Worker routing.
    if (fullPath === 'inputs.tool_args' || fullPath === 'agent_requirements') {
      continue;
    }
    if (FORBIDDEN_OVERRIDE_KEYS.has(normalized)) {
      hits.push(fullPath);
    }
    if (value && typeof value === 'object') {
      scanForbiddenKeys(value, fullPath, hits);
    }
  }
}

export interface ValidatedDispatch {
  request: DispatchRequest;
  workspacePath: string;
  effectiveTimeoutSeconds: number;
  effectiveWaitSeconds: number;
}

const SENSITIVE_SYSTEM_DIRS = new Set([
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/private/etc',
  '/System',
]);

const SENSITIVE_HOME_SUBDIRS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.kestreldock',
];

function isPathWithinRoot(targetReal: string, rootReal: string): boolean {
  if (targetReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return targetReal.startsWith(prefix);
}

export function resolveRealPathOrAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }
  const tailSegments: string[] = [];
  let cursor = abs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return abs;
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(fs.realpathSync(cursor), ...tailSegments);
}

/**
 * Verifies a workspace path against an explicit allowed-workspaces whitelist (required when
 * serving KestrelDock across a network) and always blocks sensitive OS/credential directories
 * when workspace confinement is active.
 */
export function assertWorkspaceAllowed(
  workspacePath: string,
  allowedWorkspaces?: string[],
): void {
  if (!allowedWorkspaces || allowedWorkspaces.length === 0) {
    return;
  }

  const targetReal = resolveRealPathOrAncestor(workspacePath);

  for (const sysDir of SENSITIVE_SYSTEM_DIRS) {
    if (isPathWithinRoot(targetReal, sysDir)) {
      throw new PolicyViolationError(
        'workspace_not_allowed',
        `Access to protected system directory is forbidden: ${workspacePath}`,
      );
    }
  }

  const home = os.homedir();
  const managedProjectsDir = path.resolve(home, '.kestreldock', 'projects');
  const managedProjectsReal = fs.existsSync(managedProjectsDir)
    ? fs.realpathSync(managedProjectsDir)
    : managedProjectsDir;
  // Isolated Git worktrees, managed projects, outputs, and conversation archives are
  // app-managed user data directories, not credential stores. Permit only these exact subtrees;
  // callers must still whitelist them below, and ~/.kestreldock config/secrets stay blocked.
  const managedWorkspacesDir = path.resolve(home, '.kestreldock', 'workspaces');
  const managedWorkspacesReal = fs.existsSync(managedWorkspacesDir)
    ? fs.realpathSync(managedWorkspacesDir)
    : managedWorkspacesDir;
  const managedOutputsDir = path.resolve(home, '.kestreldock', 'outputs');
  const managedOutputsReal = fs.existsSync(managedOutputsDir)
    ? fs.realpathSync(managedOutputsDir)
    : managedOutputsDir;
  const managedConversationsDir = path.resolve(home, '.kestreldock', 'conversations');
  const managedConversationsReal = fs.existsSync(managedConversationsDir)
    ? fs.realpathSync(managedConversationsDir)
    : managedConversationsDir;

  for (const sub of SENSITIVE_HOME_SUBDIRS) {
    const sens = path.resolve(home, sub);
    const sensReal = fs.existsSync(sens) ? fs.realpathSync(sens) : sens;
    if (isPathWithinRoot(targetReal, sensReal)) {
      if (
        sub === '.kestreldock' &&
        (isPathWithinRoot(targetReal, managedProjectsReal) ||
          isPathWithinRoot(targetReal, managedWorkspacesReal) ||
          isPathWithinRoot(targetReal, managedOutputsReal) ||
          isPathWithinRoot(targetReal, managedConversationsReal))
      ) {
        continue;
      }
      throw new PolicyViolationError(
        'workspace_not_allowed',
        `Access to sensitive credential/config directory is forbidden: ${workspacePath}`,
      );
    }
  }

  const permitted = allowedWorkspaces.some((root) => {
    const rootReal = resolveRealPathOrAncestor(root);
    return isPathWithinRoot(targetReal, rootReal);
  });

  if (!permitted) {
    throw new PolicyViolationError(
      'workspace_not_allowed',
      `Workspace '${workspacePath}' is outside configured allowed_workspaces whitelist`,
    );
  }
}

/**
 * Checks raw dispatch requests for forbidden policy overrides without requiring local
 * workspace existence (useful before forwarding a federated task to a remote compute node).
 */
export function assertNoForbiddenOverrides(raw: unknown): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PolicyViolationError(
      'invalid_request',
      'Dispatch request must be a JSON object',
    );
  }
  const forbiddenHits: string[] = [];
  scanForbiddenKeys(raw, '', forbiddenHits);
  if (forbiddenHits.length > 0) {
    throw new PolicyViolationError(
      'forbidden_override',
      `Refused attempt to override protected role policy fields: ${forbiddenHits.join(', ')}`,
      forbiddenHits,
    );
  }
}

/**
 * Strictly validates an untrusted dispatch request from a cloud primary agent.
 * Hard-blocks any attempt to override role policy, soul, skills, tools, model, or sandbox.
 */
export function validateDispatchRequest(
  raw: unknown,
  role: RoleDefinition,
  options: {
    defaultWorkspace: string;
    maxWaitSeconds: number;
    allowedWorkspaces?: string[];
    readOnlyMode?: boolean;
    shellPolicy?: ShellPolicyOptions;
  },
): ValidatedDispatch {
  assertNoForbiddenOverrides(raw);

  const record = raw as Record<string, unknown>;

  if (options.readOnlyMode && role.write_access === 'isolated_worktree') {
    throw new PolicyViolationError(
      'readonly_endpoint_violation',
      `Role '${role.id}' requires write_access='${role.write_access}' and is blocked on read-only endpoints`,
    );
  }
  if (options.readOnlyMode && role.write_access === 'workspace_direct') {
    const rawInputs = record['inputs'];
    const requestedTool =
      rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)
        ? (rawInputs as Record<string, unknown>)['tool']
        : undefined;
    const isExplicitReadOnlyTool =
      role.adapter === 'tool_worker' &&
      typeof requestedTool === 'string' &&
      DETERMINISTIC_TOOL_PERMISSIONS[requestedTool] === 'read' &&
      !MUTATING_DETERMINISTIC_TOOLS.has(requestedTool);
    if (!isExplicitReadOnlyTool) {
      throw new PolicyViolationError(
        'readonly_endpoint_violation',
        `Role '${role.id}' with write_access='workspace_direct' requires an explicit read-only tool on read-only endpoints`,
      );
    }
  }

  const unknownTop = Object.keys(record).filter((k) => !ALLOWED_TOP_LEVEL_FIELDS.has(k));
  if (unknownTop.length > 0) {
    throw new PolicyViolationError(
      'unknown_field',
      `Disallowed top-level request fields: ${unknownTop.join(', ')}`,
      unknownTop,
    );
  }

  if (record['agent_id'] !== undefined && (
    typeof record['agent_id'] !== 'string' ||
    !/^(?:[a-z][a-z0-9_-]{0,47}|(?:builtin|role):[a-z][a-z0-9_-]{0,47}\/[a-z][a-z0-9_-]{0,47})$/.test(record['agent_id'])
  )) {
    throw new PolicyViolationError('invalid_agent_id', 'agent_id must be a canonical Agent ID');
  }
  if (record['agent_version'] !== undefined && (
    typeof record['agent_version'] !== 'string' ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(record['agent_version']) ||
    typeof record['agent_id'] !== 'string'
  )) {
    throw new PolicyViolationError('invalid_agent_version', 'agent_version must be a valid SemVer and requires agent_id');
  }

  if (record['agent_requirements'] !== undefined) {
    const requirements = record['agent_requirements'];
    if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) {
      throw new PolicyViolationError('invalid_agent_requirements', 'agent_requirements must be an object');
    }
    const req = requirements as Record<string, unknown>;
    const allowed = new Set([
      'task_class', 'required_tools', 'required_mcp_tools', 'backend', 'model_id',
      'min_context_tokens', 'allow_partial', 'verify',
    ]);
    const unknown = Object.keys(req).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      throw new PolicyViolationError('unknown_field', `Disallowed agent_requirements fields: ${unknown.join(', ')}`, unknown);
    }
    if (typeof req['task_class'] !== 'string' ||
        !/^[a-z][a-z0-9_-]{0,47}(?:\/[a-z][a-z0-9_-]{0,47})?$/.test(req['task_class'])) {
      throw new PolicyViolationError('invalid_agent_requirements', 'agent_requirements.task_class must be a canonical group or group/role ID');
    }
    for (const key of ['required_tools', 'required_mcp_tools'] as const) {
      const values = req[key];
      if (values !== undefined && (!Array.isArray(values) || values.length > 32 ||
        !values.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 128))) {
        throw new PolicyViolationError('invalid_agent_requirements', `agent_requirements.${key} must be an array of at most 32 names`);
      }
    }
    for (const key of ['backend', 'model_id'] as const) {
      if (req[key] !== undefined && (typeof req[key] !== 'string' || req[key].length === 0 || req[key].length > 128)) {
        throw new PolicyViolationError('invalid_agent_requirements', `agent_requirements.${key} must be a non-empty string up to 128 characters`);
      }
    }
    if (req['min_context_tokens'] !== undefined &&
        (typeof req['min_context_tokens'] !== 'number' || !Number.isSafeInteger(req['min_context_tokens']) || req['min_context_tokens'] < 1 || req['min_context_tokens'] > 1_000_000)) {
      throw new PolicyViolationError('invalid_agent_requirements', 'agent_requirements.min_context_tokens must be an integer from 1 to 1000000');
    }
    for (const key of ['allow_partial', 'verify'] as const) {
      if (req[key] !== undefined && typeof req[key] !== 'boolean') {
        throw new PolicyViolationError('invalid_agent_requirements', `agent_requirements.${key} must be boolean`);
      }
    }
  }

  if (record['task_difficulty'] !== undefined &&
      !['low', 'medium', 'high'].includes(String(record['task_difficulty']))) {
    throw new PolicyViolationError('invalid_task_difficulty', 'task_difficulty must be low, medium, or high');
  }

  if (typeof record['role'] !== 'string' || record['role'].trim().length === 0) {
    throw new PolicyViolationError('invalid_request', 'Field "role" must be a non-empty string');
  }
  if (typeof record['task'] !== 'string' || record['task'].trim().length === 0) {
    throw new PolicyViolationError('invalid_request', 'Field "task" must be a non-empty string');
  }

  let validatedInputs: DispatchRequest['inputs'];
  if (record['inputs'] !== undefined) {
    if (
      !record['inputs'] ||
      typeof record['inputs'] !== 'object' ||
      Array.isArray(record['inputs'])
    ) {
      throw new PolicyViolationError('invalid_request', 'Field "inputs" must be an object');
    }
    const inp = record['inputs'] as Record<string, unknown>;
    const unknownInputFields = Object.keys(inp).filter((k) => !ALLOWED_INPUT_FIELDS.has(k));
    if (unknownInputFields.length > 0) {
      throw new PolicyViolationError(
        'unknown_field',
        `Disallowed fields in "inputs": ${unknownInputFields.join(', ')}`,
        unknownInputFields,
      );
    }
    if (inp['workspace'] !== undefined && typeof inp['workspace'] !== 'string') {
      throw new PolicyViolationError('invalid_request', '"inputs.workspace" must be a string');
    }
    if (inp['base_revision'] !== undefined && typeof inp['base_revision'] !== 'string') {
      throw new PolicyViolationError('invalid_request', '"inputs.base_revision" must be a string');
    }
    if (
      inp['paths'] !== undefined &&
      (!Array.isArray(inp['paths']) || !inp['paths'].every((p) => typeof p === 'string'))
    ) {
      throw new PolicyViolationError('invalid_request', '"inputs.paths" must be a string array');
    }
    let validatedInlineImages: Array<{ name: string; mime_type: string; data_base64: string }> | undefined;
    if (inp['inline_images'] !== undefined) {
      if (!Array.isArray(inp['inline_images']) || inp['inline_images'].length > MAX_INLINE_IMAGES) {
        throw new PolicyViolationError('invalid_request', `"inputs.inline_images" must be an array of at most ${MAX_INLINE_IMAGES} items`);
      }
      validatedInlineImages = inp['inline_images'].map((rawImg, idx) => {
        if (!rawImg || typeof rawImg !== 'object' || Array.isArray(rawImg)) {
          throw new PolicyViolationError('invalid_request', `"inputs.inline_images[${idx}]" must be an object`);
        }
        const rec = rawImg as Record<string, unknown>;
        const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
        const mime = typeof rec['mime_type'] === 'string' ? rec['mime_type'].trim().toLowerCase() : '';
        const b64 = typeof rec['data_base64'] === 'string' ? rec['data_base64'].trim() : '';
        if (!name || name.length > 160 || !ALLOWED_INLINE_IMAGE_MIMES.has(mime) || !b64 || b64.length > MAX_INLINE_IMAGE_B64_CHARS) {
          throw new PolicyViolationError('invalid_request', `"inputs.inline_images[${idx}]" has invalid name, mime_type, or size`);
        }
        return { name, mime_type: mime, data_base64: b64 };
      });
    }
    if (inp['tool'] !== undefined && typeof inp['tool'] !== 'string') {
      throw new PolicyViolationError('invalid_request', '"inputs.tool" must be a string');
    }
    if (
      inp['tool_args'] !== undefined &&
      (!inp['tool_args'] || typeof inp['tool_args'] !== 'object' || Array.isArray(inp['tool_args']))
    ) {
      throw new PolicyViolationError('invalid_request', '"inputs.tool_args" must be an object');
    }

    // If role is tool_worker, verify requested tool is in role.tools allowlist
    // and enforce hard read-only isolation for mutating/shell tools on /mcp/ro
    if (role.adapter === 'tool_worker' && typeof inp['tool'] === 'string') {
      if (!role.tools.includes(inp['tool'])) {
        throw new PolicyViolationError(
          'tool_not_allowed',
          `Tool '${inp['tool']}' is not in role '${role.name}' allowlist: [${role.tools.join(', ')}]`,
        );
      }
      assertToolPermission(inp['tool'], role.permission_tier ?? 'read', 'dispatch_admission');
      if (
        inp['tool'] === 'shell_exec' &&
        typeof (inp['tool_args'] as Record<string, unknown> | undefined)?.['command'] === 'string'
      ) {
        assertShellCommandPermission(
          (inp['tool_args'] as Record<string, unknown>)['command'] as string,
          role.permission_tier ?? 'read',
          'dispatch_admission',
          options.shellPolicy,
        );
      }
      if (options.readOnlyMode && MUTATING_DETERMINISTIC_TOOLS.has(inp['tool'])) {
        throw new PolicyViolationError(
          'readonly_endpoint_violation',
          `Tool '${inp['tool']}' mutates local state or runs shell commands and is blocked on read-only endpoints`,
        );
      }
    }

    validatedInputs = {
      workspace: inp['workspace'] as string | undefined,
      base_revision: inp['base_revision'] as string | undefined,
      paths: inp['paths'] as string[] | undefined,
      ...(validatedInlineImages && validatedInlineImages.length > 0 ? { inline_images: validatedInlineImages } : {}),
      tool: inp['tool'] as string | undefined,
      tool_args: inp['tool_args'] as Record<string, unknown> | undefined,
      extra: inp['extra'] as Record<string, unknown> | undefined,
    };
  }

  let validatedConstraints: DispatchRequest['constraints'];
  if (record['constraints'] !== undefined) {
    if (
      !record['constraints'] ||
      typeof record['constraints'] !== 'object' ||
      Array.isArray(record['constraints'])
    ) {
      throw new PolicyViolationError('invalid_request', 'Field "constraints" must be an object');
    }
    const c = record['constraints'] as Record<string, unknown>;
    const unknownConstraintFields = Object.keys(c).filter(
      (k) => !ALLOWED_CONSTRAINT_FIELDS.has(k),
    );
    if (unknownConstraintFields.length > 0) {
      throw new PolicyViolationError(
        'unknown_field',
        `Disallowed fields in "constraints": ${unknownConstraintFields.join(', ')}`,
        unknownConstraintFields,
      );
    }
    if (c['worker'] !== undefined) {
      if (typeof c['worker'] !== 'string' || !CONSTRAINT_WORKER_REF_RE.test(c['worker'].trim())) {
        throw new PolicyViolationError(
          'invalid_request',
          'Field "constraints.worker" must be a valid worker reference (e.g. "builtin:pi_worker" or an external worker ID)',
        );
      }
    }
    if (c['network_scope'] !== undefined) {
      if (c['network_scope'] !== 'local_only' && c['network_scope'] !== 'any') {
        throw new PolicyViolationError(
          'invalid_request',
          'Field "constraints.network_scope" must be "local_only" or "any"',
        );
      }
    }
    validatedConstraints = {
      max_findings: typeof c['max_findings'] === 'number' ? c['max_findings'] : undefined,
      focus: typeof c['focus'] === 'string' ? c['focus'] : undefined,
      notes: typeof c['notes'] === 'string' ? c['notes'] : undefined,
      worker: typeof c['worker'] === 'string' ? c['worker'].trim() : undefined,
      network_scope:
        c['network_scope'] === 'local_only' || c['network_scope'] === 'any'
          ? c['network_scope']
          : undefined,
    };
  }

  // Enforce timeout_seconds ceiling
  let effectiveTimeoutSeconds = role.timeout_seconds;
  if (record['timeout_seconds'] !== undefined) {
    if (
      typeof record['timeout_seconds'] !== 'number' ||
      !Number.isFinite(record['timeout_seconds']) ||
      record['timeout_seconds'] <= 0
    ) {
      throw new PolicyViolationError(
        'invalid_request',
        '"timeout_seconds" must be a positive number',
      );
    }
    const timeoutCeiling =
      options.shellPolicy?.trustMode === 'personal'
        ? Math.max(role.timeout_seconds, 1800)
        : role.timeout_seconds;
    if (record['timeout_seconds'] > timeoutCeiling) {
      throw new PolicyViolationError(
        'timeout_exceeds_policy',
        `Requested timeout_seconds (${record['timeout_seconds']}) exceeds role '${role.name}' ceiling (${timeoutCeiling})`,
      );
    }
    effectiveTimeoutSeconds = Math.floor(record['timeout_seconds']);
  }

  // Optional max_turns override (permitted only in personal trust_mode, capped at global ceiling)
  if (record['max_turns'] !== undefined) {
    if (options.shellPolicy?.trustMode !== 'personal') {
      throw new PolicyViolationError(
        'forbidden_override',
        'Field "max_turns" override is only permitted in personal trust_mode',
        ['max_turns'],
      );
    }
    if (
      typeof record['max_turns'] !== 'number' ||
      !Number.isInteger(record['max_turns']) ||
      record['max_turns'] < 1 ||
      record['max_turns'] > 200
    ) {
      throw new PolicyViolationError(
        'invalid_request',
        '"max_turns" must be an integer between 1 and 200',
      );
    }
  }

  if (record['reasoning_mode'] !== undefined
    && record['reasoning_mode'] !== 'off' && record['reasoning_mode'] !== 'low'
    && record['reasoning_mode'] !== 'medium' && record['reasoning_mode'] !== 'high') {
    throw new PolicyViolationError('invalid_request', '"reasoning_mode" must be one of off, low, medium, high');
  }

  // Clamp wait_seconds
  let effectiveWaitSeconds = 0;
  if (record['wait_seconds'] !== undefined) {
    if (
      typeof record['wait_seconds'] !== 'number' ||
      !Number.isFinite(record['wait_seconds']) ||
      record['wait_seconds'] < 0
    ) {
      throw new PolicyViolationError(
        'invalid_request',
        '"wait_seconds" must be a non-negative number',
      );
    }
    effectiveWaitSeconds = Math.min(record['wait_seconds'], options.maxWaitSeconds);
  }

  if (record['target_node'] !== undefined && typeof record['target_node'] !== 'string') {
    throw new PolicyViolationError('invalid_request', '"target_node" must be a string');
  }

  let validatedTaskContract: Record<string, unknown> | undefined;
  if (record['task_contract'] !== undefined) {
    if (
      !record['task_contract'] ||
      typeof record['task_contract'] !== 'object' ||
      Array.isArray(record['task_contract'])
    ) {
      throw new PolicyViolationError('invalid_task_contract', '"task_contract" must be a JSON object');
    }
    validatedTaskContract = record['task_contract'] as Record<string, unknown>;
  }

  const workspacePath = path.resolve(validatedInputs?.workspace ?? options.defaultWorkspace);
  assertWorkspaceAllowed(workspacePath, options.allowedWorkspaces);
  if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) {
    throw new PolicyViolationError(
      'invalid_workspace',
      `Workspace path does not exist or is not a directory: ${workspacePath}`,
    );
  }

  if (record['remote_target_agent_id'] !== undefined) {
    if (typeof record['remote_target_agent_id'] !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/.test(record['remote_target_agent_id'].trim())) {
      throw new PolicyViolationError('invalid_request', 'remote_target_agent_id must be a valid agent identifier');
    }
    if (record['agent_id'] !== undefined || record['agent_requirements'] !== undefined) {
      throw new PolicyViolationError('invalid_agent_route', 'remote_target_agent_id cannot be combined with agent_id or agent_requirements');
    }
  }

  const request: DispatchRequest = {
    role: record['role'].trim(),
    task: record['task'].trim(),
    ...(typeof record['agent_id'] === 'string' ? { agent_id: record['agent_id'] } : {}),
    ...(typeof record['agent_version'] === 'string' ? { agent_version: record['agent_version'] } : {}),
    ...(record['agent_requirements'] ? { agent_requirements: record['agent_requirements'] as DispatchRequest['agent_requirements'] } : {}),
    ...(record['task_difficulty'] === 'low' || record['task_difficulty'] === 'medium' || record['task_difficulty'] === 'high'
      ? { task_difficulty: record['task_difficulty'] }
      : {}),
    ...(typeof record['project'] === 'string' && record['project'].trim()
      ? { project: record['project'].trim() }
      : {}),
    target_node:
      typeof record['target_node'] === 'string' && record['target_node'].trim()
        ? record['target_node'].trim()
        : undefined,
    ...(typeof record['remote_target_agent_id'] === 'string' && record['remote_target_agent_id'].trim() ? { remote_target_agent_id: record['remote_target_agent_id'].trim() } : {}),
    inputs: validatedInputs,
    constraints: validatedConstraints,
    timeout_seconds: effectiveTimeoutSeconds,
    wait_seconds: effectiveWaitSeconds,
    batch_id: typeof record['batch_id'] === 'string' ? record['batch_id'] : undefined,
    ...(validatedTaskContract ? { task_contract: validatedTaskContract } : {}),
    ...(record['reasoning_mode'] !== undefined ? { reasoning_mode: record['reasoning_mode'] as DispatchRequest['reasoning_mode'] } : {}),
  };

  return {
    request,
    workspacePath,
    effectiveTimeoutSeconds,
    effectiveWaitSeconds,
  };
}

/**
 * Hard routing guard: `local_only` roles MUST NEVER be dispatched to a non-local backend.
 */
export function assertDataPolicyCompliance(
  role: RoleDefinition,
  backend: InferenceBackend,
): void {
  if (role.data_policy === 'local_only' && !backend.isLocal) {
    throw new PolicyViolationError(
      'data_policy_violation',
      `Role '${role.name}' enforces data_policy='local_only' and cannot route to non-local backend '${backend.name}' (${backend.baseUrl})`,
    );
  }
}
