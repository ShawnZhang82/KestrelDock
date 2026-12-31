import crypto from 'node:crypto';
import type { AgentWorkflowSpec } from '../agent-workflow.js';
import {
  computeCustomToolSha256,
  CustomToolRegistry,
  type CustomToolRuntime,
} from '../custom-tools.js';
import type { NodeCapabilityMatchCandidateV1 } from '../node-capability-matching.js';
import { PolicyViolationError } from '../policy.js';
import type { PermissionTier } from '../types.js';
import {
  collectWorkflowBindingIssues,
  type WorkflowBindingPreflightDeps,
} from '../workflow-binding-preflight.js';
import type {
  PersistedWorkflowVersionRecord,
  WorkflowCatalogAuditEventRecord,
  WorkflowCompatibilityOutcome,
  WorkflowDefinitionRecord,
  WorkflowPlacementResolutionRecord,
  WorkflowPlacementScopeRecord,
  WorkflowPlacementStrategyRecord,
  WorkflowPlatformHook,
  WorkflowValidationOutcome,
} from '../workflow-platform-hook.js';
import type {
  WorkflowCatalogSummaryView,
  WorkflowCoordinatorDeps,
  WorkflowReferencedCustomToolInfo,
} from './types.js';

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/;

/**
 * P57 (BUG-020): Cohesive P15.1–P15.2 Workflow Catalog, Validation & Version
 * Governance Service extracted from WorkflowPlatformCoordinator.
 */
export class WorkflowCatalogService {
  constructor(
    private readonly deps: WorkflowCoordinatorDeps,
    private readonly requirePlatform: () => WorkflowPlatformHook,
  ) {}

  private bindingPreflightDeps(tenantId?: string): WorkflowBindingPreflightDeps {
    return {
      getAgent: (id) => this.deps.agentRegistry.getAgent(id),
      getRole: (id) => this.deps.roleRegistry.get(id),
      hasWorkflowVersion: (workflowId, version) =>
        version !== undefined
          ? Boolean(this.getWorkflowVersion(workflowId, version, tenantId))
          : this.listWorkflowVersions(workflowId, tenantId).length > 0,
    };
  }

  private validateDefinitionWithBindings(rawDef: unknown, tenantId?: string): WorkflowValidationOutcome {
    const base = this.requirePlatform().validateDefinition(rawDef);
    const bindingIssues = collectWorkflowBindingIssues(
      rawDef && typeof rawDef === 'object' ? (rawDef as { nodes?: Array<Record<string, unknown>> }) : undefined,
      this.bindingPreflightDeps(tenantId),
    );
    return {
      ...base,
      ok: base.ok && bindingIssues.length === 0,
      issues: [...base.issues, ...bindingIssues],
    };
  }

  public async validateWorkflowDefinition(
    rawDef: unknown,
    options: {
      resolvePlacement?: boolean;
      placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
      nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
      nowMs?: number;
      tenantId?: string;
    } = {},
  ): Promise<{
    validation: WorkflowValidationOutcome;
    placement?: WorkflowPlacementResolutionRecord;
  }> {
    const platform = this.requirePlatform();
    const validation = this.validateDefinitionWithBindings(rawDef, options.tenantId);
    if (!validation.ok || !options.resolvePlacement) {
      return { validation };
    }

    const def = rawDef as WorkflowDefinitionRecord;
    let candidates: readonly NodeCapabilityMatchCandidateV1[];
    let nodePoolsByNodeId: Readonly<Record<string, readonly string[]>> | undefined;
    if (options.placementCandidates) {
      candidates = options.placementCandidates;
      nodePoolsByNodeId = options.nodePoolsByNodeId;
    } else {
      const live = await this.deps.collectPlacementCandidates();
      candidates = live.candidates;
      nodePoolsByNodeId = live.nodePoolsByNodeId;
    }

    const placement = platform.resolvePlacement({
      definition: def,
      candidates,
      nodePoolsByNodeId,
      stageRoleBindings: this.resolveStageRoleBindings(def),
      nowMs: options.nowMs,
    });
    return { validation, placement };
  }

  public resolveStageRoleBindings(def: WorkflowDefinitionRecord): Record<string, string> {
    const bindings: Record<string, string> = {};
    for (const node of def.nodes ?? []) {
      if (node.kind !== 'agent') continue;
      if (typeof node.roleId === 'string' && node.roleId.trim().length > 0) {
        bindings[node.id] = node.roleId.trim();
        continue;
      }
      if (typeof node.agentId === 'string' && node.agentId.trim().length > 0) {
        const agent = this.deps.agentRegistry.getAgent(node.agentId);
        if (agent?.role) bindings[node.id] = agent.role;
      }
    }
    return bindings;
  }

  public extractReferencedCustomTools(def: WorkflowDefinitionRecord): WorkflowReferencedCustomToolInfo[] {
    const map = new Map<
      string,
      { stages: Set<string>; pinnedSha256?: string; declaredRuntime?: CustomToolRuntime }
    >();
    const ensure = (rawName: string) => {
      const name = rawName.trim().toLowerCase();
      let entry = map.get(name);
      if (!entry) {
        entry = { stages: new Set<string>() };
        map.set(name, entry);
      }
      return entry;
    };

    for (const ct of def.runtimeDependencies?.customTools ?? []) {
      const entry = ensure(ct.name);
      if (ct.sha256) entry.pinnedSha256 = ct.sha256;
      if (ct.runtime) entry.declaredRuntime = ct.runtime;
    }
    for (const node of def.nodes ?? []) {
      if (node.toolName === 'custom_tool_run' && typeof node.toolArgs?.['name'] === 'string') {
        const entry = ensure(String(node.toolArgs['name']));
        entry.stages.add(node.id);
      }
      for (const ct of node.runtimeDependencies?.customTools ?? []) {
        const entry = ensure(ct.name);
        entry.stages.add(node.id);
        if (ct.sha256) entry.pinnedSha256 = ct.sha256;
        if (ct.runtime) entry.declaredRuntime = ct.runtime;
      }
    }

    const registry = new CustomToolRegistry(this.deps.customToolsDir);
    const out: WorkflowReferencedCustomToolInfo[] = [];
    for (const [name, meta] of [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      let localAvailable = false;
      let localRuntime: CustomToolRuntime | undefined;
      let localSha256: string | undefined;
      try {
        const loaded = registry.getTool(name);
        if (loaded) {
          localAvailable = true;
          localRuntime = loaded.runtime;
          localSha256 = computeCustomToolSha256(Buffer.from(loaded.code, 'utf8'));
        }
      } catch {
        // invalid or unreadable custom tool name
      }
      out.push({
        name,
        stages: [...meta.stages].sort(),
        ...(meta.pinnedSha256 ? { pinnedSha256: meta.pinnedSha256 } : {}),
        ...(meta.declaredRuntime ? { declaredRuntime: meta.declaredRuntime } : {}),
        localAvailable,
        ...(localRuntime ? { localRuntime } : {}),
        ...(localSha256 ? { localSha256 } : {}),
      });
    }
    return out;
  }

  public resolveTargetWorkflowVersion(
    workflowId: string,
    version?: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord {
    const rec = version
      ? this.getWorkflowVersion(workflowId, version, tenantId)
      : (() => {
          const versions = this.listWorkflowVersions(workflowId, tenantId);
          return versions.find((v) => v.active) ?? versions[versions.length - 1] ?? null;
        })();
    if (!rec) {
      throw new PolicyViolationError(
        'workflow_not_found',
        `Workflow '${workflowId}${version ? `@${version}` : ''}' not found`,
      );
    }
    return rec;
  }

  public migrateLegacyWorkflowSpec(
    legacy: AgentWorkflowSpec,
    options: {
      workflowId: string;
      owner: string;
      description?: string;
      tags?: string[];
      placementScope?: WorkflowPlacementScopeRecord;
      placementStrategy?: WorkflowPlacementStrategyRecord;
      allowedNodes?: string[];
      allowedPools?: string[];
      maxTier?: PermissionTier;
    },
  ): WorkflowDefinitionRecord {
    return this.requirePlatform().migrateLegacySpec(legacy, options);
  }

  public createWorkflowDraft(
    rawDef: unknown,
    version: string,
    options: { tenantId?: string | null; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    const platform = this.requirePlatform();
    if (!SEMVER_RE.test(version)) {
      throw new PolicyViolationError('invalid_workflow_version', `Workflow version '${version}' must follow semver (e.g. 1.0.0)`);
    }
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      throw new PolicyViolationError('invalid_workflow_definition', 'Workflow definition must be a JSON object');
    }
    const def = rawDef as WorkflowDefinitionRecord;
    if (typeof def.workflowId !== 'string' || !/^[a-z][a-z0-9._:-]{0,63}$/.test(def.workflowId)) {
      throw new PolicyViolationError('invalid_workflow_id', 'workflowId must match safe identifier pattern');
    }
    const existing = this.deps.stateStore.getWorkflowCatalogVersion(def.workflowId, version);
    if (existing) {
      throw new PolicyViolationError(
        'workflow_version_exists',
        `Workflow '${def.workflowId}@${version}' already exists; create a new version instead`,
      );
    }

    const now = new Date().toISOString();
    const validation = platform.validateDefinition(def);
    const definitionHash =
      validation.definitionHash
      ?? crypto.createHash('sha256').update(JSON.stringify(def)).digest('hex');

    const record: PersistedWorkflowVersionRecord = {
      schemaVersion: 1,
      workflowId: def.workflowId,
      version,
      state: 'draft',
      active: false,
      tenantId: options.tenantId ?? null,
      definition: JSON.parse(JSON.stringify(def)) as WorkflowDefinitionRecord,
      definitionHash,
      createdAt: now,
      updatedAt: now,
      validatedAt: null,
      publishedAt: null,
      deprecatedAt: null,
      deprecationReason: null,
      archivedAt: null,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(record);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId: record.workflowId,
      version: record.version,
      action: 'draft_created',
      fromState: null,
      toState: 'draft',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return record;
  }

  public updateWorkflowDraft(
    workflowId: string,
    version: string,
    rawDef: unknown,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    const platform = this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'draft') {
      throw new PolicyViolationError(
        'workflow_version_immutable',
        `Cannot mutate '${workflowId}@${version}' in state '${existing.state}'; create a new draft version instead`,
      );
    }
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
      throw new PolicyViolationError('invalid_workflow_definition', 'Workflow definition must be a JSON object');
    }
    const def = rawDef as WorkflowDefinitionRecord;
    if (def.workflowId !== workflowId) {
      throw new PolicyViolationError(
        'workflow_id_mismatch',
        `Updated definition workflowId '${def.workflowId}' does not match '${workflowId}'`,
      );
    }
    const now = new Date().toISOString();
    const validation = platform.validateDefinition(def);
    const definitionHash =
      validation.definitionHash
      ?? crypto.createHash('sha256').update(JSON.stringify(def)).digest('hex');
    const updated: PersistedWorkflowVersionRecord = {
      ...existing,
      definition: JSON.parse(JSON.stringify(def)) as WorkflowDefinitionRecord,
      definitionHash,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(updated);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'draft_updated',
      fromState: 'draft',
      toState: 'draft',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return updated;
  }

  /**
   * BUG-019: Fail-closed verification of all `kind: 'team'` stages (existence, tenant
   * ownership, and Role permission ceiling <= workflow maxTier) shared by validate,
   * publish, and runtime execution.
   */
  private assertWorkflowTeamStagesValid(
    definition: WorkflowDefinitionRecord,
    tenantId?: string,
  ): void {
    const PERM_RANK: Record<string, number> = {
      read: 0,
      write: 1,
      execute: 2,
      deploy: 3,
      admin: 4,
    };
    const maxTier = definition.permissionRequirements?.maxTier ?? 'read';
    const maxRank = PERM_RANK[maxTier] ?? 0;
    for (const node of definition.nodes) {
      if (node.kind !== 'team') continue;
      const teamId = node.teamConfig?.teamId?.trim();
      if (!teamId) {
        throw new PolicyViolationError(
          'missing_team_config',
          `Team stage '${node.id}' requires teamConfig.teamId.`,
        );
      }
      const team = this.deps.stateStore.getTeam(teamId, tenantId);
      if (!team) {
        throw new PolicyViolationError(
          'team_not_found',
          `Team stage '${node.id}' references unknown or inaccessible team '${teamId}'.`,
        );
      }
      for (const member of team.members) {
        const boundAgent = member.agentId ? this.deps.agentRegistry.getAgent(member.agentId) : undefined;
        const roleId = boundAgent?.role ?? member.roleId;
        const role = this.deps.roleRegistry.get(roleId);
        if (!role) {
          throw new PolicyViolationError(
            'team_member_role_unknown',
            `Team '${team.name}' member '${member.label}' references unknown role '${roleId}'.`,
          );
        }
        const memberRank = PERM_RANK[role.permission_tier ?? 'read'] ?? 99;
        if (memberRank > maxRank) {
          throw new PolicyViolationError(
            'team_permission_tier_exceeded',
            `Team '${team.name}' member '${member.label}' role '${roleId}' has permission_tier='${role.permission_tier}' exceeding workflow maxTier='${maxTier}'.`,
          );
        }
      }
    }
  }

  public validateWorkflowVersion(
    workflowId: string,
    version: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { record: PersistedWorkflowVersionRecord; validation: WorkflowValidationOutcome } {
    this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'draft') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Only 'draft' versions can be validated (current state: '${existing.state}')`,
      );
    }
    const validation = this.validateDefinitionWithBindings(existing.definition, options.tenantId);
    if (!validation.ok) {
      throw Object.assign(
        new PolicyViolationError(
          'workflow_validation_failed',
          `Workflow '${workflowId}@${version}' failed validation: ${validation.issues.map((i) => i.code).join(', ')}`,
        ),
        { issues: validation.issues },
      );
    }
    this.assertWorkflowTeamStagesValid(existing.definition, options.tenantId);
    const now = new Date().toISOString();
    const validated: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'validated',
      definitionHash: validation.definitionHash ?? existing.definitionHash,
      validatedAt: now,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(validated);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'validated',
      fromState: 'draft',
      toState: 'validated',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return { record: validated, validation };
  }

  public publishWorkflowVersion(
    workflowId: string,
    version: string,
    options: { allowBreakingUpgrade?: boolean; tenantId?: string; actor?: string } = {},
  ): { record: PersistedWorkflowVersionRecord; compatibility?: WorkflowCompatibilityOutcome } {
    const platform = this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'validated') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Only 'validated' versions can be published (current state: '${existing.state}')`,
      );
    }
    this.assertWorkflowTeamStagesValid(existing.definition, options.tenantId);
    const publishBindingIssues = collectWorkflowBindingIssues(
      existing.definition as unknown as { nodes?: Array<Record<string, unknown>> },
      this.bindingPreflightDeps(options.tenantId),
    );
    if (publishBindingIssues.length > 0) {
      throw Object.assign(
        new PolicyViolationError(
          'workflow_agent_binding_invalid',
          `Workflow binding preflight failed: ${publishBindingIssues.map((i) => i.code).join(', ')}`,
        ),
        { issues: publishBindingIssues },
      );
    }
    let compatibility: WorkflowCompatibilityOutcome | undefined;
    const currentActive = this.deps.stateStore.getActiveWorkflowCatalogVersion(workflowId);
    if (currentActive) {
      compatibility = platform.checkVersionCompatibility(currentActive.definition, existing.definition);
      if (compatibility.requiresExplicitUpgrade && options.allowBreakingUpgrade !== true) {
        throw new PolicyViolationError(
          'workflow_breaking_upgrade_requires_opt_in',
          `Publishing '${workflowId}@${version}' introduces breaking changes (${compatibility.issues
            .filter((i) => i.severity === 'breaking')
            .map((i) => i.code)
            .join(', ')}); pass allowBreakingUpgrade=true for explicit upgrade`,
        );
      }
    }

    const now = new Date().toISOString();
    const published: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'published',
      active: true,
      publishedAt: now,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(published);
    this.deps.stateStore.setActiveWorkflowCatalogVersion(workflowId, version);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'published',
      fromState: 'validated',
      toState: 'published',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return { record: this.deps.stateStore.getWorkflowCatalogVersion(workflowId, version)!, compatibility };
  }

  public deprecateWorkflowVersion(
    workflowId: string,
    version: string,
    reason: string,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    this.requirePlatform();
    if (!reason || !reason.trim()) {
      throw new PolicyViolationError('invalid_request', 'Deprecation requires a non-empty reason');
    }
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.state !== 'published') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Only 'published' versions can be deprecated (current state: '${existing.state}')`,
      );
    }
    if (existing.active) {
      throw new PolicyViolationError(
        'cannot_deprecate_active_workflow',
        `Cannot deprecate currently active version '${workflowId}@${version}'; publish or rollback to another version first`,
      );
    }
    const now = new Date().toISOString();
    const deprecated: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'deprecated',
      deprecatedAt: now,
      deprecationReason: reason.trim(),
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(deprecated);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'deprecated',
      fromState: 'published',
      toState: 'deprecated',
      actor: options.actor ?? 'local',
      reason: reason.trim(),
      recordedAt: now,
    });
    return deprecated;
  }

  public archiveWorkflowVersion(
    workflowId: string,
    version: string,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    this.requirePlatform();
    const existing = this.requireCatalogVersion(workflowId, version, options.tenantId);
    if (existing.active) {
      throw new PolicyViolationError(
        'cannot_archive_active_workflow',
        `Cannot archive currently active version '${workflowId}@${version}'`,
      );
    }
    if (existing.state === 'published') {
      throw new PolicyViolationError(
        'invalid_workflow_state_transition',
        `Published version '${workflowId}@${version}' must be deprecated before archiving`,
      );
    }
    if (existing.state === 'archived') return existing;
    const now = new Date().toISOString();
    const archived: PersistedWorkflowVersionRecord = {
      ...existing,
      state: 'archived',
      archivedAt: now,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(archived);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'archived',
      fromState: existing.state,
      toState: 'archived',
      actor: options.actor ?? 'local',
      reason: null,
      recordedAt: now,
    });
    return archived;
  }

  public rollbackWorkflowVersion(
    workflowId: string,
    targetVersion: string,
    reason: string,
    options: { tenantId?: string; actor?: string } = {},
  ): PersistedWorkflowVersionRecord {
    this.requirePlatform();
    if (!reason || !reason.trim()) {
      throw new PolicyViolationError('invalid_request', 'Rollback requires a non-empty reason');
    }
    const target = this.requireCatalogVersion(workflowId, targetVersion, options.tenantId);
    if (!target.publishedAt || (target.state !== 'published' && target.state !== 'deprecated')) {
      throw new PolicyViolationError(
        'workflow_rollback_rejected',
        `Cannot rollback to '${workflowId}@${targetVersion}': target must be a previously published version (state: '${target.state}')`,
      );
    }
    const now = new Date().toISOString();
    const restored: PersistedWorkflowVersionRecord = {
      ...target,
      state: 'published',
      active: true,
      updatedAt: now,
    };
    this.deps.stateStore.upsertWorkflowCatalogVersion(restored);
    this.deps.stateStore.setActiveWorkflowCatalogVersion(workflowId, targetVersion);
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version: targetVersion,
      action: 'rolled_back',
      fromState: target.state,
      toState: 'published',
      actor: options.actor ?? 'local',
      reason: reason.trim(),
      recordedAt: now,
    });
    return this.deps.stateStore.getWorkflowCatalogVersion(workflowId, targetVersion)!;
  }

  public listWorkflowCatalog(tenantId?: string): WorkflowCatalogSummaryView[] {
    const all = this.deps.stateStore.listAllWorkflowCatalogVersions(tenantId);
    const byId = new Map<string, PersistedWorkflowVersionRecord[]>();
    for (const rec of all) {
      const list = byId.get(rec.workflowId) ?? [];
      list.push(rec);
      byId.set(rec.workflowId, list);
    }
    const summaries: WorkflowCatalogSummaryView[] = [];
    for (const [workflowId, versions] of byId.entries()) {
      const active = versions.find((v) => v.active) ?? null;
      const latest = versions[versions.length - 1]!;
      const ref = active ?? latest;
      const states: Record<string, string> = {};
      for (const v of versions) states[v.version] = v.state;
      summaries.push({
        workflowId,
        name: ref.definition.name,
        owner: ref.definition.owner,
        description: ref.definition.description,
        tags: [...ref.definition.tags],
        activeVersion: active?.version ?? null,
        latestVersion: latest.version,
        states,
        versionsCount: versions.length,
        updatedAt: versions.reduce((max, v) => (v.updatedAt > max ? v.updatedAt : max), latest.updatedAt),
      });
    }
    return summaries;
  }

  public listWorkflowVersions(workflowId: string, tenantId?: string): PersistedWorkflowVersionRecord[] {
    return this.deps.stateStore.listWorkflowCatalogVersions(workflowId, tenantId);
  }

  public getWorkflowVersion(
    workflowId: string,
    version: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord | null {
    const rec = this.deps.stateStore.getWorkflowCatalogVersion(workflowId, version);
    if (!rec) return null;
    if (tenantId !== undefined && rec.tenantId !== tenantId) return null;
    return rec;
  }

  private findSubworkflowReferences(
    targetWorkflowId: string,
    targetVersion?: string,
    tenantId?: string,
  ): string[] {
    const refs: string[] = [];
    for (const v of this.deps.stateStore.listAllWorkflowCatalogVersions(tenantId)) {
      if (v.state === 'archived') continue;
      if (v.workflowId === targetWorkflowId && (targetVersion === undefined || v.version === targetVersion)) continue;
      const nodes = v.definition.nodes ?? [];
      for (const n of nodes) {
        if (
          n.kind === 'subworkflow' &&
          n.subworkflowId === targetWorkflowId &&
          (targetVersion === undefined || !n.subworkflowVersion || n.subworkflowVersion === targetVersion)
        ) {
          refs.push(`${v.workflowId}@${v.version}`);
          break;
        }
      }
    }
    return Array.from(new Set(refs));
  }

  public deleteWorkflowVersion(
    workflowId: string,
    version: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { deleted: boolean; workflowId: string; version: string } {
    const rec = this.getWorkflowVersion(workflowId, version, options.tenantId);
    if (!rec) {
      throw new PolicyViolationError('workflow_version_not_found', `Workflow '${workflowId}@${version}' not found.`);
    }
    if (rec.active) {
      throw new PolicyViolationError(
        'workflow_version_active',
        `Cannot delete active workflow version '${workflowId}@${version}'. Roll back or change active version first, or delete the whole workflow.`,
      );
    }
    const nonTerminal = new Set(['queued', 'running', 'awaiting_approval', 'partial']);
    const activeRunIds = this.deps.stateStore.listWorkflowRunIdsByStatus(
      {
        workflowId,
        pinnedVersion: version,
        ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      },
      [...nonTerminal],
    );
    if (activeRunIds.length > 0) {
      const runIds = activeRunIds;
      throw Object.assign(
        new PolicyViolationError('workflow_version_in_use_by_run', `Workflow version '${workflowId}@${version}' is pinned by non-terminal runs: ${runIds.join(', ')}`),
        { runIds },
      );
    }
    const references = this.findSubworkflowReferences(workflowId, version, options.tenantId);
    if (references.length > 0) {
      throw Object.assign(
        new PolicyViolationError('workflow_version_in_use_by_workflow', `Workflow version '${workflowId}@${version}' is referenced as a subworkflow by: ${references.join(', ')}`),
        { references },
      );
    }
    const res = this.deps.stateStore.deleteWorkflowCatalogVersion(workflowId, version, options.tenantId);
    if (!res.deleted) {
      throw new PolicyViolationError(
        res.reason === 'active' ? 'workflow_version_active' : 'workflow_version_not_found',
        `Could not delete workflow version '${workflowId}@${version}' (${res.reason ?? 'unknown'}).`,
      );
    }
    this.deps.stateStore.appendWorkflowCatalogEvent({
      workflowId,
      version,
      action: 'version_deleted',
      fromState: rec.state,
      toState: 'archived',
      actor: options.actor ?? 'local',
      reason: 'hard_delete',
      recordedAt: new Date().toISOString(),
    });
    return { deleted: true, workflowId, version };
  }

  public deleteWorkflow(
    workflowId: string,
    options: { tenantId?: string; actor?: string } = {},
  ): { deleted: boolean; workflowId: string; removedVersions: number } {
    const versions = this.listWorkflowVersions(workflowId, options.tenantId);
    if (versions.length === 0) {
      throw new PolicyViolationError('workflow_not_found', `Workflow '${workflowId}' not found.`);
    }
    const nonTerminal = new Set(['queued', 'running', 'awaiting_approval', 'partial']);
    const activeRunIds = this.deps.stateStore.listWorkflowRunIdsByStatus(
      {
        workflowId,
        ...(options.tenantId !== undefined ? { tenantId: options.tenantId } : {}),
      },
      [...nonTerminal],
    );
    if (activeRunIds.length > 0) {
      const runIds = activeRunIds;
      throw Object.assign(
        new PolicyViolationError('workflow_runs_active', `Workflow '${workflowId}' has non-terminal runs (${runIds.join(', ')}). Cancel them first.`),
        { runIds },
      );
    }
    const references = this.findSubworkflowReferences(workflowId, undefined, options.tenantId);
    if (references.length > 0) {
      throw Object.assign(
        new PolicyViolationError('workflow_referenced_by_subworkflow', `Workflow '${workflowId}' is referenced as a subworkflow by: ${references.join(', ')}`),
        { references },
      );
    }
    const res = this.deps.stateStore.deleteAllWorkflowCatalogVersions(workflowId, options.tenantId);
    for (const removed of res.removed) {
      this.deps.stateStore.appendWorkflowCatalogEvent({
        workflowId,
        version: removed.version,
        action: 'version_deleted',
        fromState: removed.state,
        toState: 'archived',
        actor: options.actor ?? 'local',
        reason: 'hard_delete',
        recordedAt: new Date().toISOString(),
      });
    }
    return { deleted: true, workflowId, removedVersions: res.removedVersions };
  }

  public getWorkflowCatalogEvents(
    workflowId: string,
    limit = 100,
    afterId = 0,
  ): WorkflowCatalogAuditEventRecord[] {
    return this.deps.stateStore.getWorkflowCatalogEvents(workflowId, limit, afterId);
  }

  private requireCatalogVersion(
    workflowId: string,
    version: string,
    tenantId?: string,
  ): PersistedWorkflowVersionRecord {
    const rec = this.getWorkflowVersion(workflowId, version, tenantId);
    if (!rec) {
      throw new PolicyViolationError('workflow_not_found', `Workflow '${workflowId}@${version}' not found`);
    }
    return rec;
  }
}
