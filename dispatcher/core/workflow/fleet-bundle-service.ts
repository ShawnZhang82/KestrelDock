import {
  assertSafeShellCommand,
  computeCustomToolSha256,
  CustomToolRegistry,
  type CustomToolRuntime,
} from '../custom-tools.js';
import type { NodeCapabilityMatchCandidateV1 } from '../node-capability-matching.js';
import {
  buildFleetReadinessAdvisoryProposals,
  type FleetReadinessAdvisoryProposalV1,
} from '../operation-proposals.js';
import { PolicyViolationError } from '../policy.js';
import { redactSensitiveText } from '../secret-hygiene.js';
import type { TaskAuditContext } from '../types.js';
import type {
  PersistedWorkflowVersionRecord,
  WorkflowBundleArchiveRecord,
  WorkflowBundleBuildOutcome,
  WorkflowBundleInspectionOutcome,
  WorkflowBundleSanitizeOptionsRecord,
  WorkflowDefinitionRecord,
  WorkflowPlacementResolutionRecord,
  WorkflowPlatformHook,
} from '../workflow-platform-hook.js';
import type { WorkflowCatalogService } from './catalog-service.js';
import type {
  WorkflowCoordinatorDeps,
  WorkflowFleetReadinessReport,
  WorkflowNodeFleetReadinessEntry,
  WorkflowToolPullResult,
  WorkflowToolSyncNodeAction,
  WorkflowToolSyncResult,
} from './types.js';

/**
 * P57 (BUG-020): Cohesive P21/P24 Workflow Bundle, Fleet Readiness Matrix &
 * Federated Custom-Tool Sync/Pull Service extracted from WorkflowPlatformCoordinator.
 */
export class WorkflowFleetBundleService {
  constructor(
    private readonly deps: WorkflowCoordinatorDeps,
    private readonly requirePlatform: () => WorkflowPlatformHook,
    private readonly catalog: WorkflowCatalogService,
  ) {}

  public exportWorkflowBundle(
    workflowId: string,
    version?: string,
    options?: {
      tenantId?: string;
      sanitize?: WorkflowBundleSanitizeOptionsRecord;
      includeCustomTools?: boolean;
    },
  ): WorkflowBundleBuildOutcome {
    const platform = this.requirePlatform();
    const versions = this.catalog.listWorkflowVersions(workflowId, options?.tenantId);
    const targetRec = version
      ? versions.find((v) => v.version === version)
      : versions.find((v) => v.active) ?? versions[versions.length - 1];
    if (!targetRec) {
      throw new PolicyViolationError(
        'workflow_version_not_found',
        `Workflow '${workflowId}'${version ? `@${version}` : ''} not found.`,
      );
    }

    const tools: Array<{
      name: string;
      runtime: 'bash' | 'python' | 'node';
      description?: string;
      timeoutSeconds?: number;
      content: string;
    }> = [];

    if (options?.includeCustomTools !== false) {
      const registry = new CustomToolRegistry(this.deps.customToolsDir);
      const referencedNames = new Set<string>();
      const def = targetRec.definition as unknown as {
        runtimeDependencies?: { customTools?: Array<{ name: string }> };
        nodes?: Array<{
          toolName?: string;
          toolArgs?: Record<string, unknown>;
          runtimeDependencies?: { customTools?: Array<{ name: string }> };
        }>;
      };
      for (const ct of def.runtimeDependencies?.customTools ?? []) referencedNames.add(ct.name);
      for (const n of def.nodes ?? []) {
        if (n.toolName === 'custom_tool_run' && typeof n.toolArgs?.['name'] === 'string') {
          referencedNames.add(String(n.toolArgs['name']));
        }
        for (const ct of n.runtimeDependencies?.customTools ?? []) referencedNames.add(ct.name);
      }
      for (const toolName of referencedNames) {
        try {
          const loaded = registry.getTool(toolName);
          if (loaded) {
            tools.push({
              name: loaded.name,
              runtime: loaded.runtime,
              description: loaded.description,
              timeoutSeconds: loaded.timeout_seconds,
              content: loaded.code,
            });
          }
        } catch {
          // Skip invalid/unreadable custom tool name
        }
      }
    }

    return platform.buildWorkflowBundle({
      version: targetRec.version,
      definition: targetRec.definition,
      tools,
      sanitize: options?.sanitize,
    });
  }

  public async inspectWorkflowBundle(
    bundle: WorkflowBundleArchiveRecord,
    options?: { resolvePlacement?: boolean },
  ): Promise<WorkflowBundleInspectionOutcome & { placement?: WorkflowPlacementResolutionRecord }> {
    const platform = this.requirePlatform();
    const inspection = platform.inspectWorkflowBundle(bundle);
    if (!inspection.ok || !options?.resolvePlacement) {
      return inspection;
    }
    const wfFile = bundle.files.find((f) => f.path === bundle.manifest.workflowFile);
    if (!wfFile) return inspection;
    try {
      const parsed = JSON.parse(wfFile.content);
      const valRes = await this.catalog.validateWorkflowDefinition(parsed, { resolvePlacement: true });
      return {
        ...inspection,
        ...(valRes.placement ? { placement: valRes.placement } : {}),
      };
    } catch {
      return inspection;
    }
  }

  public async installWorkflowBundle(
    bundle: WorkflowBundleArchiveRecord,
    options?: {
      dryRun?: boolean;
      installTools?: boolean;
      overwriteTools?: boolean;
      allowToolInstall?: boolean;
      conflictPolicy?: 'fail' | 'rename_id' | 'bump_version' | 'skip';
      overrideWorkflowId?: string;
      overrideVersion?: string;
      syncToNodes?: string[] | 'all_online';
      tenantId?: string | null;
      actor?: string;
    },
  ): Promise<{
    ok: boolean;
    dryRun: boolean;
    inspection: WorkflowBundleInspectionOutcome;
    placement?: WorkflowPlacementResolutionRecord;
    installedTools: string[];
    skippedTools: string[];
    toolSync?: WorkflowToolSyncResult;
    version?: PersistedWorkflowVersionRecord;
    skipped?: boolean;
    issues: Array<{ code: string; path: string; message: string }>;
  }> {
    const inspected = await this.inspectWorkflowBundle(bundle, { resolvePlacement: true });
    if (!inspected.ok || !inspected.manifest) {
      return {
        ok: false,
        dryRun: options?.dryRun === true,
        inspection: inspected,
        placement: inspected.placement,
        installedTools: [],
        skippedTools: [],
        issues: inspected.issues,
      };
    }

    if (
      options?.allowToolInstall === false &&
      inspected.bundledTools.length > 0 &&
      (options?.installTools !== false || options?.overwriteTools === true)
    ) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Installing or overwriting host-global bundled custom tools requires platform operator privileges (pass install_tools=false to import only the workflow definition).',
      );
    }

    if (options?.dryRun) {
      return {
        ok: true,
        dryRun: true,
        inspection: inspected,
        placement: inspected.placement,
        installedTools: [],
        skippedTools: [],
        issues: [],
      };
    }

    const wfFile = bundle.files.find((f) => f.path === inspected.manifest!.workflowFile);
    if (!wfFile) {
      return {
        ok: false,
        dryRun: false,
        inspection: inspected,
        installedTools: [],
        skippedTools: [],
        issues: [{ code: 'missing_workflow_file', path: 'workflowFile', message: 'Workflow file missing in bundle.' }],
      };
    }

    const parsedDef = JSON.parse(wfFile.content) as Record<string, unknown>;
    let targetWorkflowId = options?.overrideWorkflowId?.trim() || inspected.manifest.workflowId;
    let targetVersion = options?.overrideVersion?.trim() || inspected.manifest.version;
    const conflictPolicy = options?.conflictPolicy ?? 'fail';

    const existing = this.catalog.getWorkflowVersion(targetWorkflowId, targetVersion, options?.tenantId ?? undefined);
    if (existing) {
      if (conflictPolicy === 'skip') {
        return {
          ok: true,
          dryRun: false,
          inspection: inspected,
          placement: inspected.placement,
          installedTools: [],
          skippedTools: [],
          version: existing,
          skipped: true,
          issues: [],
        };
      }
      if (conflictPolicy === 'rename_id') {
        const suffix = Date.now().toString(36).slice(-4);
        const safeBase = targetWorkflowId
          .toLowerCase()
          .replace(/[^a-z0-9._:-]+/g, '-')
          .replace(/^[^a-z]+/, 'wf-')
          .slice(0, 48);
        let candidate = `${safeBase}-imported-${suffix}`;
        let attempt = 1;
        while (this.catalog.getWorkflowVersion(candidate, targetVersion, options?.tenantId ?? undefined) && attempt < 50) {
          candidate = `${safeBase.slice(0, 44)}-imported-${suffix}-${attempt++}`;
        }
        targetWorkflowId = candidate;
      } else if (conflictPolicy === 'bump_version') {
        const parts = targetVersion.split('.').map((n) => Number.parseInt(n, 10));
        if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
          let patch = (parts[2] ?? 0) + 1;
          let candidate = `${parts[0]}.${parts[1]}.${patch}`;
          for (let tries = 0; tries < 200 && this.catalog.getWorkflowVersion(targetWorkflowId, candidate, options?.tenantId ?? undefined); tries++) {
            patch += 1;
            candidate = `${parts[0]}.${parts[1]}.${patch}`;
          }
          targetVersion = candidate;
        } else {
          targetVersion = `${targetVersion}-imported-${Date.now().toString(36).slice(-4)}`;
        }
      } else {
        throw new PolicyViolationError(
          'workflow_version_conflict',
          `Workflow '${targetWorkflowId}@${targetVersion}' already exists (specify conflictPolicy: rename_id | bump_version | skip).`,
        );
      }
    }

    const draft = this.catalog.createWorkflowDraft(
      { ...parsedDef, workflowId: targetWorkflowId },
      targetVersion,
      {
        tenantId: options?.tenantId ?? null,
        actor: options?.actor ?? 'bundle_installer',
      },
    );

    const installedTools: string[] = [];
    const skippedTools: string[] = [];
    if (options?.installTools !== false && inspected.bundledTools.length > 0) {
      const registry = new CustomToolRegistry(this.deps.customToolsDir);
      for (const tool of inspected.bundledTools) {
        const alreadyExists = registry.getTool(tool.name) !== null;
        if (alreadyExists && !options?.overwriteTools) {
          skippedTools.push(tool.name);
          continue;
        }
        await registry.createTool({
          name: tool.name,
          description: `Bundled tool from ${targetWorkflowId}@${targetVersion}`,
          runtime: tool.runtime,
          code: tool.codePreview,
          overwrite: true,
        });
        installedTools.push(tool.name);
      }
    }

    let toolSync: WorkflowToolSyncResult | undefined;
    if (
      options?.syncToNodes &&
      options?.installTools !== false &&
      inspected.bundledTools.length > 0
    ) {
      toolSync = await this.syncWorkflowToolsToNodes(targetWorkflowId, {
        version: targetVersion,
        ...(Array.isArray(options.syncToNodes) ? { targetNodes: options.syncToNodes } : {}),
        overwrite: options.overwriteTools === true,
        allowToolSync: options.allowToolInstall,
        tenantId: options.tenantId ?? undefined,
        actor: options.actor ?? 'bundle_installer',
      });
    }

    return {
      ok: true,
      dryRun: false,
      inspection: inspected,
      placement: inspected.placement,
      installedTools,
      skippedTools,
      ...(toolSync ? { toolSync } : {}),
      version: draft,
      issues: [],
    };
  }

  public async getWorkflowFleetReadiness(
    workflowId: string,
    options: {
      version?: string;
      tenantId?: string;
      placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
      nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
      nowMs?: number;
    } = {},
  ): Promise<WorkflowFleetReadinessReport> {
    const platform = this.requirePlatform();
    const record = this.catalog.resolveTargetWorkflowVersion(workflowId, options.version, options.tenantId);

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
      definition: record.definition,
      candidates,
      nodePoolsByNodeId,
      stageRoleBindings: this.catalog.resolveStageRoleBindings(record.definition),
      nowMs: options.nowMs,
    });

    const referencedCustomTools = this.catalog.extractReferencedCustomTools(record.definition);
    const localAvailableToolSet = new Set(
      referencedCustomTools.filter((t) => t.localAvailable).map((t) => t.name),
    );
    const totalStages = placement.stages.length;
    const localNodeId = this.deps.nodeFederation.localNodeId;

    const nodes: WorkflowNodeFleetReadinessEntry[] = candidates.map((cand) => {
      const eligibleStages: string[] = [];
      const blockedStages: string[] = [];
      const missingCustomTools = new Set<string>();
      const mismatchedCustomTools = new Set<string>();
      const missingBinaries = new Set<string>();
      const missingRoles = new Set<string>();
      const workerIssuesMap = new Map<string, { worker: string; state: string; hint: string }>();
      const missingPythonEnvs = new Set<string>();
      const incompatibleConstraints = new Set<string>();
      const backendSummaryHints = new Set<string>();
      let missingFonts = false;
      let missingInternetEgress = false;
      let nodeOffline = !cand.snapshot || Boolean(cand.unavailableReasonCode);

      for (const stage of placement.stages) {
        if (stage.eligibleNodeIds.includes(cand.nodeId)) {
          eligibleStages.push(stage.nodeId);
        } else {
          blockedStages.push(stage.nodeId);
        }
        const diff = stage.dependencyDiff?.[cand.nodeId];
        if (diff) {
          if (diff.status === 'node_offline') {
            nodeOffline = true;
            continue;
          }
          for (const t of diff.missingCustomTools) missingCustomTools.add(t);
          for (const t of diff.mismatchedCustomTools) mismatchedCustomTools.add(t);
          for (const b of diff.missingBinaries) missingBinaries.add(b);
          for (const r of diff.missingRoles ?? []) missingRoles.add(r);
          for (const wi of diff.workerIssues ?? []) {
            if (!workerIssuesMap.has(wi.worker)) workerIssuesMap.set(wi.worker, wi);
          }
          for (const p of diff.missingPythonEnvs) missingPythonEnvs.add(p);
          for (const ic of diff.incompatibleConstraints ?? []) incompatibleConstraints.add(ic);
          if (diff.missingFonts) missingFonts = true;
          if (diff.missingInternetEgress) missingInternetEgress = true;
          if (diff.backendSummaryHint) backendSummaryHints.add(diff.backendSummaryHint);
        }
      }

      const missingCtList = nodeOffline ? [] : [...missingCustomTools].sort();
      const mismatchedCtList = nodeOffline ? [] : [...mismatchedCustomTools].sort();
      const syncableTools = nodeOffline || cand.nodeId === localNodeId
        ? []
        : [...new Set([...missingCtList, ...mismatchedCtList])]
            .filter((name) => localAvailableToolSet.has(name))
            .sort();

      const suggestedActions: string[] = [];
      if (nodeOffline) {
        suggestedActions.push(
          `node ${cand.nodeId} is offline or unreachable (${cand.unavailableReasonCode ?? 'snapshot_unavailable'}); verify connectivity and kdk serve health`,
        );
      } else {
        if (syncableTools.length > 0) {
          suggestedActions.push(`sync-tools to ${cand.nodeId}: ${syncableTools.join(', ')}`);
        }
        if (missingRoles.size > 0) {
          suggestedActions.push(`enable/bind ready roles on ${cand.nodeId}: ${[...missingRoles].sort().join(', ')}`);
        }
        for (const wi of [...workerIssuesMap.values()].sort((a, b) => a.worker.localeCompare(b.worker))) {
          suggestedActions.push(`fix worker '${wi.worker}' on ${cand.nodeId} (${wi.state}): ${wi.hint}`);
        }
        if (missingBinaries.size > 0) {
          suggestedActions.push(`install binaries on ${cand.nodeId}: ${[...missingBinaries].sort().join(', ')}`);
        }
        if (missingFonts) {
          suggestedActions.push(`install CJK fonts on ${cand.nodeId}`);
        }
        if (incompatibleConstraints.size > 0) {
          suggestedActions.push(`incompatible constraints on ${cand.nodeId}: ${[...incompatibleConstraints].sort().join(', ')}`);
        }
        if (backendSummaryHints.size > 0) {
          suggestedActions.push('replace legacy backend.summary.health == "ready" with backend.summary.active_health or role readiness');
        }
      }

      return {
        nodeId: cand.nodeId,
        isLocal: cand.nodeId === localNodeId,
        online: !nodeOffline,
        eligibleStages,
        blockedStages,
        readyStageCount: eligibleStages.length,
        totalStages,
        missingCustomTools: missingCtList,
        mismatchedCustomTools: mismatchedCtList,
        missingBinaries: [...missingBinaries].sort(),
        missingRoles: [...missingRoles].sort(),
        ...(workerIssuesMap.size > 0
          ? { workerIssues: [...workerIssuesMap.values()].sort((a, b) => a.worker.localeCompare(b.worker)) }
          : {}),
        missingPythonEnvs: [...missingPythonEnvs].sort(),
        missingFonts,
        missingInternetEgress,
        backendSummaryHints: [...backendSummaryHints],
        syncableTools,
        suggestedActions,
      };
    });

    const uncoveredStages = placement.stages
      .filter((s) => s.eligibleNodeIds.length === 0)
      .map((s) => s.nodeId);

    const advisoryProposals = buildFleetReadinessAdvisoryProposals({
      workflowId: record.workflowId,
      version: record.version,
      evaluatedAt: placement.evaluatedAt,
      nodes,
    });

    return {
      workflowId: record.workflowId,
      version: record.version,
      state: record.state,
      evaluatedAt: placement.evaluatedAt,
      placement,
      referencedCustomTools,
      nodes,
      advisoryProposals,
      fleetSummary: {
        totalNodes: nodes.length,
        fullyReadyNodes: nodes.filter((n) => n.totalStages > 0 && n.readyStageCount === n.totalStages).length,
        partiallyReadyNodes: nodes.filter((n) => n.readyStageCount > 0 && n.readyStageCount < n.totalStages).length,
        nodesNeedingToolSync: nodes.filter((n) => n.syncableTools.length > 0).length,
        allStagesCoveredByFleet: uncoveredStages.length === 0 && totalStages > 0,
        uncoveredStages,
      },
    };
  }

  public async executeFleetReadinessProposal(
    proposal: FleetReadinessAdvisoryProposalV1,
    options: {
      dryRun?: boolean;
      tenantId?: string | null;
      auditContext?: Partial<TaskAuditContext>;
    } = {},
  ) {
    if (
      proposal.action.kind !== 'sync_workflow_tools' ||
      proposal.risk.advisoryOnly ||
      !proposal.risk.autoExecutableViaP24
    ) {
      throw new PolicyViolationError(
        'advisory_only_remediation_blocked',
        `Fleet readiness proposal '${proposal.id}' (${proposal.action.kind}) is strictly advisory-only; remote role mutation or shell_exec dependency installation is prohibited.`,
      );
    }
    return this.syncWorkflowToolsToNodes(proposal.source.workflowId, {
      version: proposal.source.version,
      targetNodes: [proposal.action.targetNodeId],
      toolNames: proposal.action.tools,
      dryRun: options.dryRun ?? false,
      refreshCapabilities: true,
      tenantId: options.tenantId ?? undefined,
    });
  }

  public async syncWorkflowToolsToNodes(
    workflowId: string,
    options: {
      version?: string;
      targetNodes?: string[];
      toolNames?: string[];
      overwrite?: boolean;
      dryRun?: boolean;
      refreshCapabilities?: boolean;
      allowToolSync?: boolean;
      tenantId?: string;
      actor?: string;
      placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
      nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
    } = {},
  ): Promise<WorkflowToolSyncResult> {
    if (options.allowToolSync === false) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Synchronizing custom workflow tools to federated nodes requires platform operator privileges.',
      );
    }

    const record = this.catalog.resolveTargetWorkflowVersion(workflowId, options.version, options.tenantId);
    const referenced = this.catalog.extractReferencedCustomTools(record.definition);
    const requestedToolFilter =
      Array.isArray(options.toolNames) && options.toolNames.length > 0
        ? new Set(options.toolNames.map((t) => t.trim().toLowerCase()))
        : null;
    const candidateToolNames = requestedToolFilter
      ? [...requestedToolFilter].sort()
      : referenced.map((r) => r.name);

    const registry = new CustomToolRegistry(this.deps.customToolsDir);
    const localTools: Array<{
      name: string;
      description: string;
      runtime: CustomToolRuntime;
      timeout_seconds: number;
      input_schema?: Record<string, unknown>;
      code: string;
      sha256: string;
    }> = [];
    const missingLocalTools: string[] = [];

    for (const toolName of candidateToolNames) {
      const loaded = registry.getTool(toolName);
      if (!loaded) {
        missingLocalTools.push(toolName);
        continue;
      }
      assertSafeShellCommand(loaded.code);
      if (redactSensitiveText(loaded.code) !== loaded.code) {
        throw new PolicyViolationError(
          'secret_detected_in_custom_tool',
          `Refusing to sync custom tool '${loaded.name}': potential secret material detected in tool source`,
        );
      }
      const sha256 = computeCustomToolSha256(Buffer.from(loaded.code, 'utf8'));
      localTools.push({
        name: loaded.name,
        description: loaded.description,
        runtime: loaded.runtime,
        timeout_seconds: loaded.timeout_seconds,
        ...(loaded.input_schema ? { input_schema: loaded.input_schema } : {}),
        code: loaded.code,
        sha256,
      });
    }

    let candidates: readonly NodeCapabilityMatchCandidateV1[];
    if (options.placementCandidates) {
      candidates = options.placementCandidates;
    } else {
      const live = await this.deps.collectPlacementCandidates();
      candidates = live.candidates;
    }
    const snapshotByNodeId = new Map(candidates.map((c) => [c.nodeId, c.snapshot]));
    const localNodeId = this.deps.nodeFederation.localNodeId;
    const configuredNodes = this.deps.nodeFederation.listNodes();
    const configuredById = new Map(configuredNodes.map((n) => [n.id, n]));

    let resolvedTargetNodes: string[];
    if (Array.isArray(options.targetNodes) && options.targetNodes.length > 0) {
      resolvedTargetNodes = [...new Set(options.targetNodes.map((n) => n.trim()).filter((n) => n && n !== localNodeId))];
    } else if (options.placementCandidates) {
      resolvedTargetNodes = candidates.map((c) => c.nodeId).filter((id) => id !== localNodeId);
    } else {
      resolvedTargetNodes = configuredNodes.filter((n) => n.enabled && n.id !== localNodeId).map((n) => n.id);
    }

    const dryRun = options.dryRun === true;
    const overwrite = options.overwrite !== false;
    const actions: WorkflowToolSyncNodeAction[] = [];
    const nodesToRefresh = new Set<string>();
    const syncedToolSet = new Set<string>();

    for (const nodeId of resolvedTargetNodes) {
      const cfgNode = configuredById.get(nodeId);
      const isOfflineNode = !options.placementCandidates && cfgNode && !cfgNode.enabled;
      const snap = snapshotByNodeId.get(nodeId);
      const snapCaps =
        snap && typeof snap === 'object' && Array.isArray((snap as { capabilities?: unknown }).capabilities)
          ? ((snap as { capabilities: Array<{ key?: unknown; value?: unknown }> }).capabilities)
          : [];

      for (const tool of localTools) {
        const slug = tool.name.toLowerCase();
        const availFact = snapCaps.find((f) => f.key === `tool.custom.${slug}.available`);
        const shaFact = snapCaps.find((f) => f.key === `tool.custom.${slug}.sha256`);
        const remoteExists = availFact?.value === true;
        const remoteSha256 = typeof shaFact?.value === 'string' ? shaFact.value : null;

        if (isOfflineNode) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'skipped_offline',
          });
          continue;
        }

        if (remoteExists && remoteSha256 === tool.sha256) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'skipped_up_to_date',
          });
          continue;
        }

        if (remoteExists && !overwrite) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'skipped_overwrite_disabled',
          });
          continue;
        }

        if (dryRun) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: remoteExists ? 'planned_update' : 'planned_create',
          });
          continue;
        }

        try {
          const res = await this.deps.dispatchTask(
            {
              role: 'general/tool_runner',
              target_node: nodeId,
              task: `Sync custom workflow tool '${tool.name}' (${record.workflowId}@${record.version}) to '${nodeId}'`,
              wait_seconds: 60,
              inputs: {
                tool: 'custom_tool_create',
                tool_args: {
                  name: tool.name,
                  description: tool.description,
                  runtime: tool.runtime,
                  code: tool.code,
                  timeout_seconds: tool.timeout_seconds,
                  ...(tool.input_schema ? { input_schema: tool.input_schema } : {}),
                  overwrite: true,
                },
              },
            },
            {
              auditContext: {
                workflowId: record.workflowId,
                initiator: 'system',
                initiatorId: options.actor ?? 'workflow_tool_sync',
                tenantId: options.tenantId ?? record.tenantId ?? null,
                ...((options.tenantId ?? record.tenantId ?? null) === null ? { platformOperator: true } : {}),
              },
            },
          );

          if (res.status === 'succeeded') {
            actions.push({
              nodeId,
              toolName: tool.name,
              runtime: tool.runtime,
              localSha256: tool.sha256,
              remoteSha256,
              action: remoteExists ? 'updated' : 'created',
              taskRunId: res.run_id,
            });
            nodesToRefresh.add(nodeId);
            syncedToolSet.add(tool.name);
          } else {
            actions.push({
              nodeId,
              toolName: tool.name,
              runtime: tool.runtime,
              localSha256: tool.sha256,
              remoteSha256,
              action: 'failed',
              taskRunId: res.run_id,
              error: res.error?.message ?? res.summary ?? `Remote sync status: ${res.status}`,
            });
          }
        } catch (err) {
          actions.push({
            nodeId,
            toolName: tool.name,
            runtime: tool.runtime,
            localSha256: tool.sha256,
            remoteSha256,
            action: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    const refreshedNodes: string[] = [];
    if (!dryRun && options.refreshCapabilities !== false && nodesToRefresh.size > 0) {
      for (const nodeId of nodesToRefresh) {
        if (!configuredById.has(nodeId)) continue;
        try {
          await this.deps.nodeFederation.probeNode(nodeId, { forceRefresh: true });
          refreshedNodes.push(nodeId);
        } catch {
          // Non-fatal: capability snapshot will refresh on next probe cycle
        }
      }
    }

    const summary = {
      planned: actions.filter((a) => a.action === 'planned_create' || a.action === 'planned_update').length,
      created: actions.filter((a) => a.action === 'created').length,
      updated: actions.filter((a) => a.action === 'updated').length,
      skipped: actions.filter((a) => a.action.startsWith('skipped_')).length,
      failed: actions.filter((a) => a.action === 'failed').length,
    };

    if (!dryRun && (summary.created > 0 || summary.updated > 0)) {
      this.deps.stateStore.appendWorkflowCatalogEvent({
        workflowId: record.workflowId,
        version: record.version,
        action: 'tools_synced',
        fromState: record.state,
        toState: record.state,
        actor: options.actor ?? 'workflow_tool_sync',
        reason: `Synced [${[...syncedToolSet].join(', ')}] to [${[...nodesToRefresh].join(', ')}]`,
        recordedAt: new Date().toISOString(),
      });
    }

    return {
      ok: summary.failed === 0 && missingLocalTools.length === 0,
      dryRun,
      workflowId: record.workflowId,
      version: record.version,
      targetNodes: resolvedTargetNodes,
      syncedTools: [...syncedToolSet].sort(),
      missingLocalTools,
      refreshedNodes,
      actions,
      summary,
    };
  }

  public async pullCustomToolFromNode(input: {
    sourceNodeId: string;
    toolName: string;
    overwriteLocal?: boolean;
    dryRun?: boolean;
    attachToWorkflow?: {
      workflowId: string;
      baseVersion?: string;
      nextVersion?: string;
      pinSha256?: boolean;
      publish?: boolean;
      allowBreakingUpgrade?: boolean;
    };
    allowToolPull?: boolean;
    tenantId?: string;
    actor?: string;
    placementCandidates?: readonly NodeCapabilityMatchCandidateV1[];
    nodePoolsByNodeId?: Readonly<Record<string, readonly string[]>>;
  }): Promise<WorkflowToolPullResult> {
    if (input.allowToolPull === false) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Pulling custom tools from federated nodes onto the Hub requires platform operator privileges.',
      );
    }

    const sourceNodeId = input.sourceNodeId.trim();
    if (!sourceNodeId) {
      throw new PolicyViolationError('invalid_request', 'sourceNodeId is required');
    }
    if (sourceNodeId === this.deps.nodeFederation.localNodeId) {
      throw new PolicyViolationError(
        'cannot_pull_from_local_node',
        `Cannot pull custom tool from local Hub node '${sourceNodeId}'`,
      );
    }

    const registry = new CustomToolRegistry(this.deps.customToolsDir);
    const cleanName = registry.assertValidName(input.toolName);

    const res = await this.deps.dispatchTask(
      {
        role: 'general/tool_runner',
        target_node: sourceNodeId,
        task: `Fetch custom tool '${cleanName}' from federated node '${sourceNodeId}'`,
        wait_seconds: 60,
        inputs: {
          tool: 'custom_tool_get',
          tool_args: { name: cleanName },
        },
      },
      {
        auditContext: {
          workflowId: input.attachToWorkflow?.workflowId,
          initiator: 'system',
          initiatorId: input.actor ?? 'workflow_tool_pull',
          tenantId: input.tenantId ?? null,
          ...((input.tenantId ?? null) === null ? { platformOperator: true } : {}),
        },
      },
    );

    if (res.status !== 'succeeded') {
      throw new PolicyViolationError(
        'remote_tool_pull_failed',
        `Failed to fetch custom tool '${cleanName}' from '${sourceNodeId}': ${res.error?.message ?? res.summary ?? res.status}`,
      );
    }

    const stats =
      res.result && typeof res.result['stats'] === 'object' && res.result['stats'] !== null
        ? (res.result['stats'] as Record<string, unknown>)
        : res.result;
    const remoteTool =
      stats && typeof stats['tool'] === 'object' && stats['tool'] !== null
        ? (stats['tool'] as Record<string, unknown>)
        : null;
    if (!remoteTool || typeof remoteTool['code'] !== 'string' || typeof remoteTool['runtime'] !== 'string') {
      throw new PolicyViolationError(
        'remote_tool_not_found',
        `Remote node '${sourceNodeId}' did not return valid source for custom tool '${cleanName}'`,
      );
    }

    const runtime = remoteTool['runtime'].trim().toLowerCase() as CustomToolRuntime;
    if (!['node', 'python', 'bash'].includes(runtime)) {
      throw new PolicyViolationError('invalid_request', `Unsupported remote tool runtime '${runtime}'`);
    }
    const code = remoteTool['code'];
    const description =
      typeof remoteTool['description'] === 'string' && remoteTool['description'].trim()
        ? remoteTool['description'].trim()
        : `Pulled from node '${sourceNodeId}'`;
    const timeoutSeconds =
      typeof remoteTool['timeout_seconds'] === 'number' && Number.isFinite(remoteTool['timeout_seconds'])
        ? remoteTool['timeout_seconds']
        : 60;
    const inputSchema =
      remoteTool['input_schema'] &&
      typeof remoteTool['input_schema'] === 'object' &&
      !Array.isArray(remoteTool['input_schema'])
        ? (remoteTool['input_schema'] as Record<string, unknown>)
        : undefined;

    assertSafeShellCommand(code);
    if (redactSensitiveText(code) !== code) {
      throw new PolicyViolationError(
        'secret_detected_in_custom_tool',
        `Refusing to pull custom tool '${cleanName}' from '${sourceNodeId}': potential secret material detected in tool source`,
      );
    }

    const computedSha256 = computeCustomToolSha256(Buffer.from(code, 'utf8'));
    if (typeof remoteTool['sha256'] === 'string' && remoteTool['sha256'] !== computedSha256) {
      throw new PolicyViolationError(
        'remote_tool_sha256_mismatch',
        `SHA-256 mismatch for pulled tool '${cleanName}': reported ${remoteTool['sha256']} != computed ${computedSha256}`,
      );
    }

    const existingLocal = registry.getTool(cleanName);
    const localSha256 = existingLocal
      ? computeCustomToolSha256(Buffer.from(existingLocal.code, 'utf8'))
      : null;
    const changeKind: 'new' | 'updated' | 'unchanged' = !localSha256
      ? 'new'
      : localSha256 === computedSha256
        ? 'unchanged'
        : 'updated';

    const dryRun = input.dryRun === true;
    const toolSummary = {
      name: cleanName,
      runtime,
      description,
      timeoutSeconds,
      sha256: computedSha256,
      sizeBytes: Buffer.byteLength(code, 'utf8'),
      codePreview: code.slice(0, 4000),
    };

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        sourceNodeId,
        tool: toolSummary,
        localSha256,
        changeKind,
      };
    }

    if (changeKind === 'updated' && input.overwriteLocal === false) {
      throw new PolicyViolationError(
        'tool_already_exists',
        `Local custom tool '${cleanName}' already exists with different SHA-256 (pass overwriteLocal=true to update)`,
      );
    }

    if (changeKind !== 'unchanged') {
      await registry.createTool({
        name: cleanName,
        description,
        runtime,
        code,
        input_schema: inputSchema,
        timeout_seconds: timeoutSeconds,
        overwrite: true,
      });
    }

    let workflowVersion: PersistedWorkflowVersionRecord | undefined;
    let fleetReadiness: WorkflowFleetReadinessReport | undefined;

    if (input.attachToWorkflow) {
      const attach = input.attachToWorkflow;
      const baseRec = this.catalog.resolveTargetWorkflowVersion(attach.workflowId, attach.baseVersion, input.tenantId);
      const clonedDef = JSON.parse(JSON.stringify(baseRec.definition)) as WorkflowDefinitionRecord;
      const pinSha256 = attach.pinSha256 !== false;
      const depEntry = {
        name: cleanName,
        runtime,
        ...(pinSha256 ? { sha256: computedSha256 } : {}),
      };

      let updatedOnStage = false;
      for (const node of clonedDef.nodes) {
        const matchesToolRun =
          node.toolName === 'custom_tool_run' &&
          typeof node.toolArgs?.['name'] === 'string' &&
          node.toolArgs['name'].trim().toLowerCase() === cleanName;
        const stageList = node.runtimeDependencies?.customTools;
        const idx = stageList ? stageList.findIndex((ct) => ct.name.toLowerCase() === cleanName) : -1;
        if (idx >= 0 && stageList) {
          stageList[idx] = { ...stageList[idx], ...depEntry };
          updatedOnStage = true;
        } else if (matchesToolRun) {
          if (!node.runtimeDependencies) {
            node.runtimeDependencies = { schemaVersion: 1, customTools: [depEntry] };
          } else {
            node.runtimeDependencies.customTools = [...(node.runtimeDependencies.customTools ?? []), depEntry];
          }
          updatedOnStage = true;
        }
      }

      const wfList = clonedDef.runtimeDependencies?.customTools;
      const wfIdx = wfList ? wfList.findIndex((ct) => ct.name.toLowerCase() === cleanName) : -1;
      if (wfIdx >= 0 && wfList) {
        wfList[wfIdx] = { ...wfList[wfIdx], ...depEntry };
      } else if (!updatedOnStage) {
        if (!clonedDef.runtimeDependencies) {
          clonedDef.runtimeDependencies = { schemaVersion: 1, customTools: [depEntry] };
        } else {
          clonedDef.runtimeDependencies.customTools = [...(clonedDef.runtimeDependencies.customTools ?? []), depEntry];
        }
      }

      let nextVersion = attach.nextVersion?.trim() || '';
      if (!nextVersion) {
        const parts = baseRec.version.split('.').map((n) => Number.parseInt(n, 10));
        if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
          let patch = (parts[2] ?? 0) + 1;
          let candidate = `${parts[0]}.${parts[1]}.${patch}`;
          for (
            let tries = 0;
            tries < 200 && this.catalog.getWorkflowVersion(attach.workflowId, candidate, input.tenantId);
            tries++
          ) {
            patch += 1;
            candidate = `${parts[0]}.${parts[1]}.${patch}`;
          }
          nextVersion = candidate;
        } else {
          nextVersion = `${baseRec.version}-tool-${Date.now().toString(36).slice(-4)}`;
        }
      }

      const actor = input.actor ?? 'workflow_tool_pull';
      workflowVersion = this.catalog.createWorkflowDraft(clonedDef, nextVersion, {
        tenantId: input.tenantId ?? baseRec.tenantId ?? null,
        actor,
      });

      if (attach.publish === true) {
        const valRes = this.catalog.validateWorkflowVersion(attach.workflowId, nextVersion, {
          tenantId: input.tenantId,
          actor,
        });
        if (!valRes.validation.ok) {
          throw new PolicyViolationError(
            'workflow_validation_failed',
            `Cannot publish promoted workflow '${attach.workflowId}@${nextVersion}': ${valRes.validation.issues.map((i) => i.code).join(', ')}`,
          );
        }
        const pubRes = this.catalog.publishWorkflowVersion(attach.workflowId, nextVersion, {
          allowBreakingUpgrade: attach.allowBreakingUpgrade,
          tenantId: input.tenantId,
          actor,
        });
        workflowVersion = pubRes.record;
      }

      this.deps.stateStore.appendWorkflowCatalogEvent({
        workflowId: attach.workflowId,
        version: nextVersion,
        action: 'tool_pulled',
        fromState: baseRec.state,
        toState: workflowVersion.state,
        actor,
        reason: `Pulled custom tool '${cleanName}' (${computedSha256.slice(0, 12)}) from '${sourceNodeId}'`,
        recordedAt: new Date().toISOString(),
      });

      fleetReadiness = await this.getWorkflowFleetReadiness(attach.workflowId, {
        version: nextVersion,
        tenantId: input.tenantId,
        placementCandidates: input.placementCandidates,
        nodePoolsByNodeId: input.nodePoolsByNodeId,
      });
    }

    return {
      ok: true,
      dryRun: false,
      sourceNodeId,
      tool: toolSummary,
      localSha256,
      changeKind,
      ...(workflowVersion ? { workflowVersion } : {}),
      ...(fleetReadiness ? { fleetReadiness } : {}),
    };
  }

  public async uninstallWorkflowBundle(
    workflowId: string,
    version: string,
    options?: {
      purgeTools?: boolean;
      allowPurgeTools?: boolean;
      tenantId?: string;
      actor?: string;
    },
  ): Promise<{
    ok: boolean;
    archivedVersion: PersistedWorkflowVersionRecord;
    removedTools: string[];
  }> {
    if (options?.purgeTools && options?.allowPurgeTools === false) {
      throw new PolicyViolationError(
        'platform_operator_required',
        'Purging host-global bundled custom tools requires platform operator privileges.',
      );
    }
    const existing = this.catalog.getWorkflowVersion(workflowId, version, options?.tenantId);
    if (!existing) {
      throw new PolicyViolationError('workflow_version_not_found', `Workflow '${workflowId}@${version}' not found.`);
    }
    const archived = this.catalog.archiveWorkflowVersion(workflowId, version, {
      tenantId: options?.tenantId,
      actor: options?.actor ?? 'bundle_uninstaller',
    });

    const removedTools: string[] = [];
    if (options?.purgeTools) {
      const registry = new CustomToolRegistry(this.deps.customToolsDir);
      const def = existing.definition as unknown as {
        nodes?: Array<{ toolName?: string; toolArgs?: Record<string, unknown> }>;
      };
      const names = new Set<string>();
      for (const n of def.nodes ?? []) {
        if (n.toolName === 'custom_tool_run' && typeof n.toolArgs?.['name'] === 'string') {
          names.add(String(n.toolArgs['name']));
        }
      }
      for (const name of names) {
        try {
          if (await registry.deleteTool(name)) removedTools.push(name);
        } catch {
          // non-fatal
        }
      }
    }

    return { ok: true, archivedVersion: archived, removedTools };
  }
}
