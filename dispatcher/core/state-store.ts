import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_OPERATIONS_EVENT_MAX_EVENTS,
  DEFAULT_OPERATIONS_EVENT_RETENTION_DAYS,
} from './operations-events.js';
import {
  AgentWorkflowRepository,
  type AgentRegistryAuditAction,
  type AgentRegistryAuditEvent,
  type AgentRegistryAuditEventInput,
  type AgentWorkflowPatch,
  type CreateAgentWorkflowInput,
} from './store/agent-workflow-repository.js';
import {
  ArtifactStore,
  type ArtifactChunk,
  type EventMirrorRepairReport,
} from './store/artifact-store.js';
import {
  MetricsRepository,
  type MetricSamplePruneReport,
  type MetricSampleQuery,
  type StoredMetricSample,
} from './store/metrics-repository.js';
import {
  MAX_OPERATION_RUNBOOK_EXECUTION_RECORDS,
  MAX_PENDING_OPERATION_RUNBOOK_EXECUTIONS,
  OperationsRepository,
  type BeginOperationRunbookExecutionResult,
  type OperationRunbookExecutionRecord,
  type OperationRunbookExecutionStatus,
  type StoredOperationProposal,
} from './store/operations-repository.js';
import { initializeStateStoreSchema } from './store/schema.js';
import {
  ScheduleRepository,
  type AgentMemoryEntryRecord,
  type AgentMemoryKind,
  type AgentMemorySearchHit,
  type AgentMemoryStatus,
  type AgentScheduleRecord,
  type AgentScheduleRunRecord,
  type AgentScheduleStats,
  type CreateScheduleRowInput,
  type ScheduleCircuitState,
  type ScheduleMisfirePolicy,
  type ScheduleOverlapPolicy,
  type ScheduleRunStatus,
  type ScheduleTargetKind,
  type ScheduleTriggerKind,
  type ScheduleTriggerReason,
  type UpdateScheduleRowPatch,
} from './store/schedule-repository.js';
import { SessionRepository, type SessionRecord } from './store/session-repository.js';
import {
  TeamRepository,
  type AgentChatMessageRecord,
  type AgentChatThreadSummary,
  type AgentTeamMember,
  type AgentTeamRecord,
  type AgentTeamRunRecord,
  type ArenaJudgeVerdict,
  type ChatSenderRole,
  type ChatTargetKind,
  type TeamCoordinationMode,
  type TeamExecutionOutcome,
  type TeamMemberExecutionResult,
  type GroupChatMemberRecord,
  type GroupChatTurnRecord,
  type GroupResponsePolicy,
  type GroupTurnStatus,
  type GroupTurnMode,
  type TeamRunMode,
  type TeamRunStatus,
} from './store/team-repository.js';
import {
  TaskRepository,
  type AgentQualityTaskSample,
  type AgentQualityTaskSamplePage,
  type CreateTaskInput,
  type ListTasksFilter,
} from './store/task-repository.js';
import {
  SubagentInstanceRepository,
  type SubagentInstanceRecord,
} from './store/subagent-instance-repository.js';
import {
  SubagentProposalRepository,
  type SubagentProposalDecision,
  type SubagentProposalItem,
  type SubagentProposalRecord,
} from './store/subagent-proposal-repository.js';
import {
  OpsAutonomyRepository,
  type OpsCircuitState,
  type OpsLedgerRecord,
} from './store/ops-autonomy-repository.js';
import { WorkflowRepository } from './store/workflow-repository.js';

export {
  MAX_OPERATION_RUNBOOK_EXECUTION_RECORDS,
  MAX_PENDING_OPERATION_RUNBOOK_EXECUTIONS,
};

export type {
  AgentChatMessageRecord,
  AgentChatThreadSummary,
  AgentMemoryEntryRecord,
  AgentMemoryKind,
  AgentMemorySearchHit,
  AgentMemoryStatus,
  AgentQualityTaskSample,
  AgentQualityTaskSamplePage,
  AgentRegistryAuditAction,
  AgentRegistryAuditEvent,
  AgentRegistryAuditEventInput,
  AgentScheduleRecord,
  AgentScheduleRunRecord,
  AgentScheduleStats,
  AgentTeamMember,
  AgentTeamRecord,
  AgentTeamRunRecord,
  AgentWorkflowPatch,
  ArenaJudgeVerdict,
  ArtifactChunk,
  BeginOperationRunbookExecutionResult,
  ChatSenderRole,
  ChatTargetKind,
  CreateAgentWorkflowInput,
  CreateScheduleRowInput,
  CreateTaskInput,
  EventMirrorRepairReport,
  ListTasksFilter,
  MetricSamplePruneReport,
  MetricSampleQuery,
  OpsCircuitState,
  OpsLedgerRecord,
  OperationRunbookExecutionRecord,
  OperationRunbookExecutionStatus,
  ScheduleCircuitState,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
  ScheduleRunStatus,
  ScheduleTargetKind,
  ScheduleTriggerKind,
  ScheduleTriggerReason,
  SessionRecord,
  StoredMetricSample,
  StoredOperationProposal,
  TeamCoordinationMode,
  TeamExecutionOutcome,
  TeamMemberExecutionResult,
  GroupChatMemberRecord,
  GroupChatTurnRecord,
  GroupResponsePolicy,
  GroupTurnStatus,
  GroupTurnMode,
  TeamRunMode,
  TeamRunStatus,
  UpdateScheduleRowPatch,
};

export interface StateStoreOptions {
  outputsDir?: string;
  conversationsDir?: string;
  nodeId?: string | null;
  eventMirrorMaxFileBytes?: number;
  eventMirrorRotateCount?: number;
  eventMirrorCompress?: boolean;
  metricSampleRetentionDays?: number;
  metricSampleMaxSamples?: number;
  metricGaugeSampleIntervalMs?: number;
  operationsEventRetentionDays?: number;
  operationsEventMaxEvents?: number;
}

export class StateStore {
  private readonly db: DatabaseSync;
  public readonly runsDir: string;
  public readonly outputsDir: string;
  public readonly conversationsDir: string;
  public readonly dbPath: string;
  private readonly metricsRepo: MetricsRepository;
  private readonly operationsRepo: OperationsRepository;
  private readonly artifactStore: ArtifactStore;
  private readonly taskRepo: TaskRepository;
  private readonly agentWorkflowRepo: AgentWorkflowRepository;
  private readonly workflowRepo: WorkflowRepository;
  private readonly sessionRepo: SessionRepository;
  private readonly scheduleRepo: ScheduleRepository;
  private readonly teamRepo: TeamRepository;
  private readonly subagentInstanceRepo: SubagentInstanceRepository;
  private readonly subagentProposalRepo: SubagentProposalRepository;
  private readonly opsAutonomyRepo: OpsAutonomyRepository;

  constructor(
    dbPath: string,
    runsDir: string,
    options: StateStoreOptions = {},
  ) {
    this.dbPath = dbPath;
    this.runsDir = runsDir;
    const nodeId = options.nodeId ?? null;
    const eventMirrorMaxFileBytes = options.eventMirrorMaxFileBytes ?? 5 * 1024 * 1024;
    const eventMirrorRotateCount = options.eventMirrorRotateCount ?? 3;
    const eventMirrorCompress = options.eventMirrorCompress ?? true;
    const metricSampleRetentionDays = options.metricSampleRetentionDays ?? 30;
    const metricSampleMaxSamples = options.metricSampleMaxSamples ?? 100_000;
    const metricGaugeSampleIntervalMs = options.metricGaugeSampleIntervalMs ?? 60_000;
    const operationsEventRetentionDays =
      options.operationsEventRetentionDays ?? DEFAULT_OPERATIONS_EVENT_RETENTION_DAYS;
    const operationsEventMaxEvents =
      options.operationsEventMaxEvents ?? DEFAULT_OPERATIONS_EVENT_MAX_EVENTS;

    if (!Number.isSafeInteger(metricSampleRetentionDays) || metricSampleRetentionDays < 1 || metricSampleRetentionDays > 3650) {
      throw new RangeError('metricSampleRetentionDays must be an integer between 1 and 3650');
    }
    if (!Number.isSafeInteger(metricSampleMaxSamples) || metricSampleMaxSamples < 1 || metricSampleMaxSamples > 1_000_000) {
      throw new RangeError('metricSampleMaxSamples must be an integer between 1 and 1000000');
    }
    if (!Number.isSafeInteger(metricGaugeSampleIntervalMs) || metricGaugeSampleIntervalMs < 1000 || metricGaugeSampleIntervalMs > 3_600_000) {
      throw new RangeError('metricGaugeSampleIntervalMs must be an integer between 1000 and 3600000');
    }
    if (!Number.isSafeInteger(operationsEventRetentionDays) || operationsEventRetentionDays < 1 || operationsEventRetentionDays > 3650) {
      throw new RangeError('operationsEventRetentionDays must be an integer between 1 and 3650');
    }
    if (!Number.isSafeInteger(operationsEventMaxEvents) || operationsEventMaxEvents < 1 || operationsEventMaxEvents > 1_000_000) {
      throw new RangeError('operationsEventMaxEvents must be an integer between 1 and 1000000');
    }
    if (!Number.isSafeInteger(eventMirrorMaxFileBytes) || eventMirrorMaxFileBytes < 1) {
      throw new RangeError('eventMirrorMaxFileBytes must be a positive safe integer');
    }
    if (!Number.isSafeInteger(eventMirrorRotateCount) || eventMirrorRotateCount < 0 || eventMirrorRotateCount > 32) {
      throw new RangeError('eventMirrorRotateCount must be an integer between 0 and 32');
    }

    this.outputsDir = options.outputsDir ?? path.join(path.dirname(runsDir), 'outputs');
    this.conversationsDir =
      options.conversationsDir ?? path.join(path.dirname(runsDir), 'conversations');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(this.outputsDir, { recursive: true });
    fs.mkdirSync(this.conversationsDir, { recursive: true });

    this.db = new DatabaseSync(dbPath);
    initializeStateStoreSchema(this.db);

    this.metricsRepo = new MetricsRepository(this.db, {
      retentionDays: metricSampleRetentionDays,
      maxSamples: metricSampleMaxSamples,
      gaugeSampleIntervalMs: metricGaugeSampleIntervalMs,
    });
    this.operationsRepo = new OperationsRepository(this.db, {
      nodeId,
      retentionDays: operationsEventRetentionDays,
      maxEvents: operationsEventMaxEvents,
    });
    this.artifactStore = new ArtifactStore(this.db, {
      runsDir: this.runsDir,
      outputsDir: this.outputsDir,
      conversationsDir: this.conversationsDir,
      eventMirrorMaxFileBytes,
      eventMirrorRotateCount,
      eventMirrorCompress,
      getTask: (runId) => this.getTask(runId),
      appendEvent: (runId, eventType, payload, opts) =>
        this.appendEvent(runId, eventType, payload, opts),
      appendMetricSamples: (samples) => this.appendMetricSamples(samples),
    });
    this.taskRepo = new TaskRepository(this.db, {
      nodeId,
      artifactStore: this.artifactStore,
      operationsRepo: this.operationsRepo,
      metricsRepo: this.metricsRepo,
      appendMetricSamples: (samples) => this.appendMetricSamples(samples),
    });
    this.agentWorkflowRepo = new AgentWorkflowRepository(this.db);
    this.workflowRepo = new WorkflowRepository(this.db);
    this.sessionRepo = new SessionRepository(this.db, {
      nodeId,
      getConversationLogPath: (runId, createdAt) =>
        this.artifactStore.getConversationLogPath(runId, createdAt),
    });
    this.scheduleRepo = new ScheduleRepository(this.db);
    this.teamRepo = new TeamRepository(this.db);
    this.subagentInstanceRepo = new SubagentInstanceRepository(this.db);
    this.subagentProposalRepo = new SubagentProposalRepository(this.db);
    this.opsAutonomyRepo = new OpsAutonomyRepository(this.db);

    // Retention is enforced on startup and every metric write; legacy task metrics remain untouched.
    this.metricsRepo.pruneMetricSamples(Date.now());
    this.operationsRepo.backfillOperationsIncidents();
    this.operationsRepo.backfillOperationsEvents();
    this.operationsRepo.pruneOperationsEvents(Date.now());
  }

  public close(): void {
    this.db.close();
  }

  /**
   * P19 Track A — Atomic online SQLite snapshot via VACUUM INTO (WAL-safe).
   */
  public backupDatabaseTo(destPath: string): void {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { force: true });
    }
    const escaped = resolved.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  // ---- ArtifactStore & Run Directory Paths ----

  public getRunDir(...args: Parameters<ArtifactStore['getRunDir']>): ReturnType<ArtifactStore['getRunDir']> {
    return this.artifactStore.getRunDir(...args);
  }
  public getArtifactsDir(...args: Parameters<ArtifactStore['getArtifactsDir']>): ReturnType<ArtifactStore['getArtifactsDir']> {
    return this.artifactStore.getArtifactsDir(...args);
  }
  public getConversationLogPath(...args: Parameters<ArtifactStore['getConversationLogPath']>): ReturnType<ArtifactStore['getConversationLogPath']> {
    return this.artifactStore.getConversationLogPath(...args);
  }
  public getOutputMirrorPath(...args: Parameters<ArtifactStore['getOutputMirrorPath']>): ReturnType<ArtifactStore['getOutputMirrorPath']> {
    return this.artifactStore.getOutputMirrorPath(...args);
  }
  public getExportedOutputFiles(...args: Parameters<ArtifactStore['getExportedOutputFiles']>): ReturnType<ArtifactStore['getExportedOutputFiles']> {
    return this.artifactStore.getExportedOutputFiles(...args);
  }
  public ensureRunDirs(...args: Parameters<ArtifactStore['ensureRunDirs']>): ReturnType<ArtifactStore['ensureRunDirs']> {
    return this.artifactStore.ensureRunDirs(...args);
  }
  public reconcileEventMirrors(...args: Parameters<ArtifactStore['reconcileEventMirrors']>): ReturnType<ArtifactStore['reconcileEventMirrors']> {
    return this.artifactStore.reconcileEventMirrors(...args);
  }
  public writeArtifact(...args: Parameters<ArtifactStore['writeArtifact']>): ReturnType<ArtifactStore['writeArtifact']> {
    return this.artifactStore.writeArtifact(...args);
  }
  public readArtifactChunk(...args: Parameters<ArtifactStore['readArtifactChunk']>): ReturnType<ArtifactStore['readArtifactChunk']> {
    return this.artifactStore.readArtifactChunk(...args);
  }

  // ---- TaskRepository (Tasks, Events, Context Entries, Traces & Recovery) ----

  public createTask(...args: Parameters<TaskRepository['createTask']>): ReturnType<TaskRepository['createTask']> {
    return this.taskRepo.createTask(...args);
  }
  public getTask(...args: Parameters<TaskRepository['getTask']>): ReturnType<TaskRepository['getTask']> {
    return this.taskRepo.getTask(...args);
  }
  public getTaskByAuditContext(...args: Parameters<TaskRepository['getTaskByAuditContext']>): ReturnType<TaskRepository['getTaskByAuditContext']> {
    return this.taskRepo.getTaskByAuditContext(...args);
  }
  public listTasks(...args: Parameters<TaskRepository['listTasks']>): ReturnType<TaskRepository['listTasks']> {
    return this.taskRepo.listTasks(...args);
  }
  public listProtectedSandboxRunIds(): Set<string> {
    return this.taskRepo.listProtectedSandboxRunIds();
  }
  public listAgentQualitySamples(...args: Parameters<TaskRepository['listAgentQualitySamples']>): ReturnType<TaskRepository['listAgentQualitySamples']> {
    return this.taskRepo.listAgentQualitySamples(...args);
  }
  public listAllTasks(...args: Parameters<TaskRepository['listAllTasks']>): ReturnType<TaskRepository['listAllTasks']> {
    return this.taskRepo.listAllTasks(...args);
  }
  public getEventCount(...args: Parameters<TaskRepository['getEventCount']>): ReturnType<TaskRepository['getEventCount']> {
    return this.taskRepo.getEventCount(...args);
  }
  public countByStatus(...args: Parameters<TaskRepository['countByStatus']>): ReturnType<TaskRepository['countByStatus']> {
    return this.taskRepo.countByStatus(...args);
  }
  public transitionStatus(...args: Parameters<TaskRepository['transitionStatus']>): ReturnType<TaskRepository['transitionStatus']> {
    return this.taskRepo.transitionStatus(...args);
  }
  public updateProcessInfo(...args: Parameters<TaskRepository['updateProcessInfo']>): ReturnType<TaskRepository['updateProcessInfo']> {
    return this.taskRepo.updateProcessInfo(...args);
  }
  public updateWorktreePath(...args: Parameters<TaskRepository['updateWorktreePath']>): ReturnType<TaskRepository['updateWorktreePath']> {
    return this.taskRepo.updateWorktreePath(...args);
  }
  public updateAgentCheckpoint(...args: Parameters<TaskRepository['updateAgentCheckpoint']>): ReturnType<TaskRepository['updateAgentCheckpoint']> {
    return this.taskRepo.updateAgentCheckpoint(...args);
  }
  public updateAgentPlan(...args: Parameters<TaskRepository['updateAgentPlan']>): ReturnType<TaskRepository['updateAgentPlan']> {
    return this.taskRepo.updateAgentPlan(...args);
  }
  public updateVerificationResult(...args: Parameters<TaskRepository['updateVerificationResult']>): ReturnType<TaskRepository['updateVerificationResult']> {
    return this.taskRepo.updateVerificationResult(...args);
  }
  public updateRecoveryPlan(...args: Parameters<TaskRepository['updateRecoveryPlan']>): ReturnType<TaskRepository['updateRecoveryPlan']> {
    return this.taskRepo.updateRecoveryPlan(...args);
  }
  public listChildTasks(...args: Parameters<TaskRepository['listChildTasks']>): ReturnType<TaskRepository['listChildTasks']> {
    return this.taskRepo.listChildTasks(...args);
  }
  public putContextEntry(...args: Parameters<TaskRepository['putContextEntry']>): ReturnType<TaskRepository['putContextEntry']> {
    return this.taskRepo.putContextEntry(...args);
  }
  public listContextEntries(...args: Parameters<TaskRepository['listContextEntries']>): ReturnType<TaskRepository['listContextEntries']> {
    return this.taskRepo.listContextEntries(...args);
  }
  public deleteContextEntry(...args: Parameters<TaskRepository['deleteContextEntry']>): ReturnType<TaskRepository['deleteContextEntry']> {
    return this.taskRepo.deleteContextEntry(...args);
  }
  public updateApproval(...args: Parameters<TaskRepository['updateApproval']>): ReturnType<TaskRepository['updateApproval']> {
    return this.taskRepo.updateApproval(...args);
  }
  public setReviewRunId(...args: Parameters<TaskRepository['setReviewRunId']>): ReturnType<TaskRepository['setReviewRunId']> {
    return this.taskRepo.setReviewRunId(...args);
  }
  public appendEvent(...args: Parameters<TaskRepository['appendEvent']>): ReturnType<TaskRepository['appendEvent']> {
    return this.taskRepo.appendEvent(...args);
  }
  public hasEvent(...args: Parameters<TaskRepository['hasEvent']>): ReturnType<TaskRepository['hasEvent']> {
    return this.taskRepo.hasEvent(...args);
  }
  public getLatestEventId(...args: Parameters<TaskRepository['getLatestEventId']>): ReturnType<TaskRepository['getLatestEventId']> {
    return this.taskRepo.getLatestEventId(...args);
  }
  public getEvents(...args: Parameters<TaskRepository['getEvents']>): ReturnType<TaskRepository['getEvents']> {
    return this.taskRepo.getEvents(...args);
  }
  public getTraceRuns(...args: Parameters<TaskRepository['getTraceRuns']>): ReturnType<TaskRepository['getTraceRuns']> {
    return this.taskRepo.getTraceRuns(...args);
  }
  public getTraceEvents(...args: Parameters<TaskRepository['getTraceEvents']>): ReturnType<TaskRepository['getTraceEvents']> {
    return this.taskRepo.getTraceEvents(...args);
  }
  public recoverOrphanedTasks(...args: Parameters<TaskRepository['recoverOrphanedTasks']>): ReturnType<TaskRepository['recoverOrphanedTasks']> {
    return this.taskRepo.recoverOrphanedTasks(...args);
  }

  // ---- OperationsRepository (Events, Incidents, Proposals & Runbooks) ----

  public appendOperationsEvent(...args: Parameters<OperationsRepository['appendOperationsEvent']>): ReturnType<OperationsRepository['appendOperationsEvent']> {
    return this.operationsRepo.appendOperationsEvent(...args);
  }
  public recordOperationsEvent(...args: Parameters<OperationsRepository['recordOperationsEvent']>): ReturnType<OperationsRepository['recordOperationsEvent']> {
    return this.operationsRepo.recordOperationsEvent(...args);
  }
  public pruneOperationsEvents(...args: Parameters<OperationsRepository['pruneOperationsEvents']>): ReturnType<OperationsRepository['pruneOperationsEvents']> {
    return this.operationsRepo.pruneOperationsEvents(...args);
  }
  public getLatestOperationsEventByResource(...args: Parameters<OperationsRepository['getLatestOperationsEventByResource']>): ReturnType<OperationsRepository['getLatestOperationsEventByResource']> {
    return this.operationsRepo.getLatestOperationsEventByResource(...args);
  }
  public registerOperationProposals(...args: Parameters<OperationsRepository['registerOperationProposals']>): ReturnType<OperationsRepository['registerOperationProposals']> {
    return this.operationsRepo.registerOperationProposals(...args);
  }
  public getOperationProposal(...args: Parameters<OperationsRepository['getOperationProposal']>): ReturnType<OperationsRepository['getOperationProposal']> {
    return this.operationsRepo.getOperationProposal(...args);
  }
  public listOperationProposals(...args: Parameters<OperationsRepository['listOperationProposals']>): ReturnType<OperationsRepository['listOperationProposals']> {
    return this.operationsRepo.listOperationProposals(...args);
  }
  public approveOperationProposal(...args: Parameters<OperationsRepository['approveOperationProposal']>): ReturnType<OperationsRepository['approveOperationProposal']> {
    return this.operationsRepo.approveOperationProposal(...args);
  }
  public getOperationRunbookExecution(...args: Parameters<OperationsRepository['getOperationRunbookExecution']>): ReturnType<OperationsRepository['getOperationRunbookExecution']> {
    return this.operationsRepo.getOperationRunbookExecution(...args);
  }
  public beginOperationRunbookExecution(...args: Parameters<OperationsRepository['beginOperationRunbookExecution']>): ReturnType<OperationsRepository['beginOperationRunbookExecution']> {
    return this.operationsRepo.beginOperationRunbookExecution(...args);
  }
  public completeOperationRunbookExecution(...args: Parameters<OperationsRepository['completeOperationRunbookExecution']>): ReturnType<OperationsRepository['completeOperationRunbookExecution']> {
    return this.operationsRepo.completeOperationRunbookExecution(...args);
  }
  public failOperationRunbookExecution(...args: Parameters<OperationsRepository['failOperationRunbookExecution']>): ReturnType<OperationsRepository['failOperationRunbookExecution']> {
    return this.operationsRepo.failOperationRunbookExecution(...args);
  }
  public rollbackOperationRunbookExecution(...args: Parameters<OperationsRepository['rollbackOperationRunbookExecution']>): ReturnType<OperationsRepository['rollbackOperationRunbookExecution']> {
    return this.operationsRepo.rollbackOperationRunbookExecution(...args);
  }
  public listOperationRunbookExecutions(...args: Parameters<OperationsRepository['listOperationRunbookExecutions']>): ReturnType<OperationsRepository['listOperationRunbookExecutions']> {
    return this.operationsRepo.listOperationRunbookExecutions(...args);
  }
  public getOperationsIncident(...args: Parameters<OperationsRepository['getOperationsIncident']>): ReturnType<OperationsRepository['getOperationsIncident']> {
    return this.operationsRepo.getOperationsIncident(...args);
  }
  public listOperationsIncidents(...args: Parameters<OperationsRepository['listOperationsIncidents']>): ReturnType<OperationsRepository['listOperationsIncidents']> {
    return this.operationsRepo.listOperationsIncidents(...args);
  }
  public acknowledgeOperationsIncident(...args: Parameters<OperationsRepository['acknowledgeOperationsIncident']>): ReturnType<OperationsRepository['acknowledgeOperationsIncident']> {
    return this.operationsRepo.acknowledgeOperationsIncident(...args);
  }
  public resolveOperationsIncident(...args: Parameters<OperationsRepository['resolveOperationsIncident']>): ReturnType<OperationsRepository['resolveOperationsIncident']> {
    return this.operationsRepo.resolveOperationsIncident(...args);
  }
  public getOperationsEventCount(...args: Parameters<OperationsRepository['getOperationsEventCount']>): ReturnType<OperationsRepository['getOperationsEventCount']> {
    return this.operationsRepo.getOperationsEventCount(...args);
  }
  public listLatestOperationsEvents(...args: Parameters<OperationsRepository['listLatestOperationsEvents']>): ReturnType<OperationsRepository['listLatestOperationsEvents']> {
    return this.operationsRepo.listLatestOperationsEvents(...args);
  }
  public listOperationsEvents(...args: Parameters<OperationsRepository['listOperationsEvents']>): ReturnType<OperationsRepository['listOperationsEvents']> {
    return this.operationsRepo.listOperationsEvents(...args);
  }

  // ---- MetricsRepository ----

  public appendMetricSamples(...args: Parameters<MetricsRepository['appendMetricSamples']>): ReturnType<MetricsRepository['appendMetricSamples']> {
    return this.metricsRepo.appendMetricSamples(...args);
  }
  public appendMetricSample(...args: Parameters<MetricsRepository['appendMetricSample']>): ReturnType<MetricsRepository['appendMetricSample']> {
    return this.metricsRepo.appendMetricSample(...args);
  }
  public pruneMetricSamples(...args: Parameters<MetricsRepository['pruneMetricSamples']>): ReturnType<MetricsRepository['pruneMetricSamples']> {
    return this.metricsRepo.pruneMetricSamples(...args);
  }
  public listMetricSamples(...args: Parameters<MetricsRepository['listMetricSamples']>): ReturnType<MetricsRepository['listMetricSamples']> {
    return this.metricsRepo.listMetricSamples(...args);
  }
  public listLatestMetricSamples(...args: Parameters<MetricsRepository['listLatestMetricSamples']>): ReturnType<MetricsRepository['listLatestMetricSamples']> {
    return this.metricsRepo.listLatestMetricSamples(...args);
  }

  // ---- AgentWorkflowRepository ----

  public appendAgentRegistryEvent(...args: Parameters<AgentWorkflowRepository['appendAgentRegistryEvent']>): ReturnType<AgentWorkflowRepository['appendAgentRegistryEvent']> {
    return this.agentWorkflowRepo.appendAgentRegistryEvent(...args);
  }
  public getAgentRegistryEvents(...args: Parameters<AgentWorkflowRepository['getAgentRegistryEvents']>): ReturnType<AgentWorkflowRepository['getAgentRegistryEvents']> {
    return this.agentWorkflowRepo.getAgentRegistryEvents(...args);
  }
  public createAgentWorkflow(...args: Parameters<AgentWorkflowRepository['createAgentWorkflow']>): ReturnType<AgentWorkflowRepository['createAgentWorkflow']> {
    return this.agentWorkflowRepo.createAgentWorkflow(...args);
  }
  public getAgentWorkflow(...args: Parameters<AgentWorkflowRepository['getAgentWorkflow']>): ReturnType<AgentWorkflowRepository['getAgentWorkflow']> {
    return this.agentWorkflowRepo.getAgentWorkflow(...args);
  }
  public listAgentWorkflows(...args: Parameters<AgentWorkflowRepository['listAgentWorkflows']>): ReturnType<AgentWorkflowRepository['listAgentWorkflows']> {
    return this.agentWorkflowRepo.listAgentWorkflows(...args);
  }
  public updateAgentWorkflow(...args: Parameters<AgentWorkflowRepository['updateAgentWorkflow']>): ReturnType<AgentWorkflowRepository['updateAgentWorkflow']> {
    return this.agentWorkflowRepo.updateAgentWorkflow(...args);
  }
  public appendAgentWorkflowEvent(...args: Parameters<AgentWorkflowRepository['appendAgentWorkflowEvent']>): ReturnType<AgentWorkflowRepository['appendAgentWorkflowEvent']> {
    return this.agentWorkflowRepo.appendAgentWorkflowEvent(...args);
  }
  public getAgentWorkflowEvents(...args: Parameters<AgentWorkflowRepository['getAgentWorkflowEvents']>): ReturnType<AgentWorkflowRepository['getAgentWorkflowEvents']> {
    return this.agentWorkflowRepo.getAgentWorkflowEvents(...args);
  }
  public recoverInterruptedAgentWorkflows(...args: Parameters<AgentWorkflowRepository['recoverInterruptedAgentWorkflows']>): ReturnType<AgentWorkflowRepository['recoverInterruptedAgentWorkflows']> {
    return this.agentWorkflowRepo.recoverInterruptedAgentWorkflows(...args);
  }

  // ---- WorkflowRepository (P15 Workflow Catalog, Runs & Artifacts) ----

  public upsertWorkflowCatalogVersion(...args: Parameters<WorkflowRepository['upsertWorkflowCatalogVersion']>): ReturnType<WorkflowRepository['upsertWorkflowCatalogVersion']> {
    return this.workflowRepo.upsertWorkflowCatalogVersion(...args);
  }
  public setActiveWorkflowCatalogVersion(...args: Parameters<WorkflowRepository['setActiveWorkflowCatalogVersion']>): ReturnType<WorkflowRepository['setActiveWorkflowCatalogVersion']> {
    return this.workflowRepo.setActiveWorkflowCatalogVersion(...args);
  }
  public getWorkflowCatalogVersion(...args: Parameters<WorkflowRepository['getWorkflowCatalogVersion']>): ReturnType<WorkflowRepository['getWorkflowCatalogVersion']> {
    return this.workflowRepo.getWorkflowCatalogVersion(...args);
  }
  public getActiveWorkflowCatalogVersion(...args: Parameters<WorkflowRepository['getActiveWorkflowCatalogVersion']>): ReturnType<WorkflowRepository['getActiveWorkflowCatalogVersion']> {
    return this.workflowRepo.getActiveWorkflowCatalogVersion(...args);
  }
  public listWorkflowCatalogVersions(...args: Parameters<WorkflowRepository['listWorkflowCatalogVersions']>): ReturnType<WorkflowRepository['listWorkflowCatalogVersions']> {
    return this.workflowRepo.listWorkflowCatalogVersions(...args);
  }
  public listAllWorkflowCatalogVersions(...args: Parameters<WorkflowRepository['listAllWorkflowCatalogVersions']>): ReturnType<WorkflowRepository['listAllWorkflowCatalogVersions']> {
    return this.workflowRepo.listAllWorkflowCatalogVersions(...args);
  }
  public deleteWorkflowCatalogVersion(...args: Parameters<WorkflowRepository['deleteWorkflowCatalogVersion']>): ReturnType<WorkflowRepository['deleteWorkflowCatalogVersion']> {
    return this.workflowRepo.deleteWorkflowCatalogVersion(...args);
  }
  public deleteAllWorkflowCatalogVersions(...args: Parameters<WorkflowRepository['deleteAllWorkflowCatalogVersions']>): ReturnType<WorkflowRepository['deleteAllWorkflowCatalogVersions']> {
    return this.workflowRepo.deleteAllWorkflowCatalogVersions(...args);
  }
  public appendWorkflowCatalogEvent(...args: Parameters<WorkflowRepository['appendWorkflowCatalogEvent']>): ReturnType<WorkflowRepository['appendWorkflowCatalogEvent']> {
    return this.workflowRepo.appendWorkflowCatalogEvent(...args);
  }
  public getWorkflowCatalogEvents(...args: Parameters<WorkflowRepository['getWorkflowCatalogEvents']>): ReturnType<WorkflowRepository['getWorkflowCatalogEvents']> {
    return this.workflowRepo.getWorkflowCatalogEvents(...args);
  }
  public createWorkflowRun(...args: Parameters<WorkflowRepository['createWorkflowRun']>): ReturnType<WorkflowRepository['createWorkflowRun']> {
    return this.workflowRepo.createWorkflowRun(...args);
  }
  public updateWorkflowRun(...args: Parameters<WorkflowRepository['updateWorkflowRun']>): ReturnType<WorkflowRepository['updateWorkflowRun']> {
    return this.workflowRepo.updateWorkflowRun(...args);
  }
  public getWorkflowRun(...args: Parameters<WorkflowRepository['getWorkflowRun']>): ReturnType<WorkflowRepository['getWorkflowRun']> {
    return this.workflowRepo.getWorkflowRun(...args);
  }
  public listWorkflowRuns(...args: Parameters<WorkflowRepository['listWorkflowRuns']>): ReturnType<WorkflowRepository['listWorkflowRuns']> {
    return this.workflowRepo.listWorkflowRuns(...args);
  }
  public listWorkflowRunIdsByStatus(...args: Parameters<WorkflowRepository['listWorkflowRunIdsByStatus']>): ReturnType<WorkflowRepository['listWorkflowRunIdsByStatus']> {
    return this.workflowRepo.listWorkflowRunIdsByStatus(...args);
  }
  public countWorkflowRuns(...args: Parameters<WorkflowRepository['countWorkflowRuns']>): ReturnType<WorkflowRepository['countWorkflowRuns']> {
    return this.workflowRepo.countWorkflowRuns(...args);
  }
  public deleteWorkflowRun(...args: Parameters<WorkflowRepository['deleteWorkflowRun']>): ReturnType<WorkflowRepository['deleteWorkflowRun']> {
    return this.workflowRepo.deleteWorkflowRun(...args);
  }
  public appendWorkflowRunEvent(...args: Parameters<WorkflowRepository['appendWorkflowRunEvent']>): ReturnType<WorkflowRepository['appendWorkflowRunEvent']> {
    return this.workflowRepo.appendWorkflowRunEvent(...args);
  }
  public getWorkflowRunEvents(...args: Parameters<WorkflowRepository['getWorkflowRunEvents']>): ReturnType<WorkflowRepository['getWorkflowRunEvents']> {
    return this.workflowRepo.getWorkflowRunEvents(...args);
  }
  public recoverInterruptedWorkflowRuns(...args: Parameters<WorkflowRepository['recoverInterruptedWorkflowRuns']>): ReturnType<WorkflowRepository['recoverInterruptedWorkflowRuns']> {
    return this.workflowRepo.recoverInterruptedWorkflowRuns(...args);
  }
  public putWorkflowArtifact(...args: Parameters<WorkflowRepository['putWorkflowArtifact']>): ReturnType<WorkflowRepository['putWorkflowArtifact']> {
    return this.workflowRepo.putWorkflowArtifact(...args);
  }
  public getWorkflowArtifact(...args: Parameters<WorkflowRepository['getWorkflowArtifact']>): ReturnType<WorkflowRepository['getWorkflowArtifact']> {
    return this.workflowRepo.getWorkflowArtifact(...args);
  }
  public listWorkflowArtifacts(...args: Parameters<WorkflowRepository['listWorkflowArtifacts']>): ReturnType<WorkflowRepository['listWorkflowArtifacts']> {
    return this.workflowRepo.listWorkflowArtifacts(...args);
  }
  public listWorkflowArtifactReferences(...args: Parameters<WorkflowRepository['listWorkflowArtifactReferences']>): ReturnType<WorkflowRepository['listWorkflowArtifactReferences']> {
    return this.workflowRepo.listWorkflowArtifactReferences(...args);
  }
  public patchWorkflowBlackboard(...args: Parameters<WorkflowRepository['patchWorkflowBlackboard']>): ReturnType<WorkflowRepository['patchWorkflowBlackboard']> {
    return this.workflowRepo.patchWorkflowBlackboard(...args);
  }

  // ---- SessionRepository (P18 First-Class Sessions) ----

  public createSession(...args: Parameters<SessionRepository['createSession']>): ReturnType<SessionRepository['createSession']> {
    return this.sessionRepo.createSession(...args);
  }
  public getSession(...args: Parameters<SessionRepository['getSession']>): ReturnType<SessionRepository['getSession']> {
    return this.sessionRepo.getSession(...args);
  }
  public listSessions(...args: Parameters<SessionRepository['listSessions']>): ReturnType<SessionRepository['listSessions']> {
    return this.sessionRepo.listSessions(...args);
  }
  public updateSession(...args: Parameters<SessionRepository['updateSession']>): ReturnType<SessionRepository['updateSession']> {
    return this.sessionRepo.updateSession(...args);
  }
  public deleteSession(...args: Parameters<SessionRepository['deleteSession']>): ReturnType<SessionRepository['deleteSession']> {
    return this.sessionRepo.deleteSession(...args);
  }
  public deleteSessionOwnedData(...args: Parameters<SessionRepository['deleteSessionOwnedData']>): ReturnType<SessionRepository['deleteSessionOwnedData']> {
    return this.sessionRepo.deleteSessionOwnedData(...args);
  }
  public attachTaskToSession(...args: Parameters<SessionRepository['attachTaskToSession']>): ReturnType<SessionRepository['attachTaskToSession']> {
    return this.sessionRepo.attachTaskToSession(...args);
  }
  public ensureAutoSessionForTask(...args: Parameters<SessionRepository['ensureAutoSessionForTask']>): ReturnType<SessionRepository['ensureAutoSessionForTask']> {
    return this.sessionRepo.ensureAutoSessionForTask(...args);
  }
  public syncUnlinkedTasksToSessions(...args: Parameters<SessionRepository['syncUnlinkedTasksToSessions']>): ReturnType<SessionRepository['syncUnlinkedTasksToSessions']> {
    return this.sessionRepo.syncUnlinkedTasksToSessions(...args);
  }
  public countTasksForSession(...args: Parameters<SessionRepository['countTasksForSession']>): ReturnType<SessionRepository['countTasksForSession']> {
    return this.sessionRepo.countTasksForSession(...args);
  }
  public listTasksForSession(...args: Parameters<SessionRepository['listTasksForSession']>): ReturnType<SessionRepository['listTasksForSession']> {
    return this.sessionRepo.listTasksForSession(...args);
  }
  public listAllTasksForSession(...args: Parameters<SessionRepository['listAllTasksForSession']>): ReturnType<SessionRepository['listAllTasksForSession']> {
    return this.sessionRepo.listAllTasksForSession(...args);
  }
  public readSessionTranscript(...args: Parameters<SessionRepository['readSessionTranscript']>): ReturnType<SessionRepository['readSessionTranscript']> {
    return this.sessionRepo.readSessionTranscript(...args);
  }

  // ---- ScheduleRepository (P35 Resident & Scheduled Agents + Persistent Memory) ----

  public createSchedule(...args: Parameters<ScheduleRepository['createSchedule']>): ReturnType<ScheduleRepository['createSchedule']> {
    return this.scheduleRepo.createSchedule(...args);
  }
  public getSchedule(...args: Parameters<ScheduleRepository['getSchedule']>): ReturnType<ScheduleRepository['getSchedule']> {
    return this.scheduleRepo.getSchedule(...args);
  }
  public listSchedules(...args: Parameters<ScheduleRepository['listSchedules']>): ReturnType<ScheduleRepository['listSchedules']> {
    return this.scheduleRepo.listSchedules(...args);
  }
  public listDueSchedules(...args: Parameters<ScheduleRepository['listDueSchedules']>): ReturnType<ScheduleRepository['listDueSchedules']> {
    return this.scheduleRepo.listDueSchedules(...args);
  }
  public updateSchedule(...args: Parameters<ScheduleRepository['updateSchedule']>): ReturnType<ScheduleRepository['updateSchedule']> {
    return this.scheduleRepo.updateSchedule(...args);
  }
  public deleteSchedule(...args: Parameters<ScheduleRepository['deleteSchedule']>): ReturnType<ScheduleRepository['deleteSchedule']> {
    return this.scheduleRepo.deleteSchedule(...args);
  }
  public recordScheduleRun(...args: Parameters<ScheduleRepository['recordScheduleRun']>): ReturnType<ScheduleRepository['recordScheduleRun']> {
    return this.scheduleRepo.recordScheduleRun(...args);
  }
  public updateScheduleRun(...args: Parameters<ScheduleRepository['updateScheduleRun']>): ReturnType<ScheduleRepository['updateScheduleRun']> {
    return this.scheduleRepo.updateScheduleRun(...args);
  }
  public listScheduleRuns(...args: Parameters<ScheduleRepository['listScheduleRuns']>): ReturnType<ScheduleRepository['listScheduleRuns']> {
    return this.scheduleRepo.listScheduleRuns(...args);
  }
  public countDailyScheduleWakes(...args: Parameters<ScheduleRepository['countDailyScheduleWakes']>): ReturnType<ScheduleRepository['countDailyScheduleWakes']> {
    return this.scheduleRepo.countDailyScheduleWakes(...args);
  }
  public sumDailyScheduleTokens(...args: Parameters<ScheduleRepository['sumDailyScheduleTokens']>): ReturnType<ScheduleRepository['sumDailyScheduleTokens']> {
    return this.scheduleRepo.sumDailyScheduleTokens(...args);
  }
  public getScheduleStats(...args: Parameters<ScheduleRepository['getScheduleStats']>): ReturnType<ScheduleRepository['getScheduleStats']> {
    return this.scheduleRepo.getScheduleStats(...args);
  }
  public putAgentMemoryEntry(...args: Parameters<ScheduleRepository['putAgentMemoryEntry']>): ReturnType<ScheduleRepository['putAgentMemoryEntry']> {
    return this.scheduleRepo.putAgentMemoryEntry(...args);
  }
  public getAgentMemoryEntry(...args: Parameters<ScheduleRepository['getAgentMemoryEntry']>): ReturnType<ScheduleRepository['getAgentMemoryEntry']> {
    return this.scheduleRepo.getAgentMemoryEntry(...args);
  }
  public listAgentMemoryEntries(...args: Parameters<ScheduleRepository['listAgentMemoryEntries']>): ReturnType<ScheduleRepository['listAgentMemoryEntries']> {
    return this.scheduleRepo.listAgentMemoryEntries(...args);
  }
  public listAgentMemoryNamespaces(...args: Parameters<ScheduleRepository['listAgentMemoryNamespaces']>): ReturnType<ScheduleRepository['listAgentMemoryNamespaces']> {
    return this.scheduleRepo.listAgentMemoryNamespaces(...args);
  }
  public deleteAgentMemoryEntry(...args: Parameters<ScheduleRepository['deleteAgentMemoryEntry']>): ReturnType<ScheduleRepository['deleteAgentMemoryEntry']> {
    return this.scheduleRepo.deleteAgentMemoryEntry(...args);
  }
  public clearAgentMemoryNamespace(...args: Parameters<ScheduleRepository['clearAgentMemoryNamespace']>): ReturnType<ScheduleRepository['clearAgentMemoryNamespace']> {
    return this.scheduleRepo.clearAgentMemoryNamespace(...args);
  }
  public pruneExpiredAgentMemory(...args: Parameters<ScheduleRepository['pruneExpiredAgentMemory']>): ReturnType<ScheduleRepository['pruneExpiredAgentMemory']> {
    return this.scheduleRepo.pruneExpiredAgentMemory(...args);
  }

  public searchAgentMemory(...args: Parameters<ScheduleRepository['searchAgentMemory']>): ReturnType<ScheduleRepository['searchAgentMemory']> {
    return this.scheduleRepo.searchAgentMemory(...args);
  }

  public proposeAgentRuleMemory(...args: Parameters<ScheduleRepository['proposeAgentRuleMemory']>): ReturnType<ScheduleRepository['proposeAgentRuleMemory']> {
    return this.scheduleRepo.proposeAgentRuleMemory(...args);
  }

  public confirmAgentRuleMemory(...args: Parameters<ScheduleRepository['confirmAgentRuleMemory']>): ReturnType<ScheduleRepository['confirmAgentRuleMemory']> {
    return this.scheduleRepo.confirmAgentRuleMemory(...args);
  }
  public pruneOldScheduleRuns(...args: Parameters<ScheduleRepository['pruneOldScheduleRuns']>): ReturnType<ScheduleRepository['pruneOldScheduleRuns']> {
    return this.scheduleRepo.pruneOldScheduleRuns(...args);
  }

  // ---- TeamRepository (P38 Agent Workgroups, Arena & Chat Threads) ----

  public createTeam(...args: Parameters<TeamRepository['createTeam']>): ReturnType<TeamRepository['createTeam']> {
    return this.teamRepo.createTeam(...args);
  }
  public getTeam(...args: Parameters<TeamRepository['getTeam']>): ReturnType<TeamRepository['getTeam']> {
    return this.teamRepo.getTeam(...args);
  }
  public listTeams(...args: Parameters<TeamRepository['listTeams']>): ReturnType<TeamRepository['listTeams']> {
    return this.teamRepo.listTeams(...args);
  }
  public updateTeam(...args: Parameters<TeamRepository['updateTeam']>): ReturnType<TeamRepository['updateTeam']> {
    return this.teamRepo.updateTeam(...args);
  }
  public deleteTeam(...args: Parameters<TeamRepository['deleteTeam']>): ReturnType<TeamRepository['deleteTeam']> {
    return this.teamRepo.deleteTeam(...args);
  }
  public createTeamRun(...args: Parameters<TeamRepository['createTeamRun']>): ReturnType<TeamRepository['createTeamRun']> {
    return this.teamRepo.createTeamRun(...args);
  }
  public updateTeamRun(...args: Parameters<TeamRepository['updateTeamRun']>): ReturnType<TeamRepository['updateTeamRun']> {
    return this.teamRepo.updateTeamRun(...args);
  }
  public getTeamRun(...args: Parameters<TeamRepository['getTeamRun']>): ReturnType<TeamRepository['getTeamRun']> {
    return this.teamRepo.getTeamRun(...args);
  }
  public listTeamRuns(...args: Parameters<TeamRepository['listTeamRuns']>): ReturnType<TeamRepository['listTeamRuns']> {
    return this.teamRepo.listTeamRuns(...args);
  }
  public deleteTeamRun(...args: Parameters<TeamRepository['deleteTeamRun']>): ReturnType<TeamRepository['deleteTeamRun']> {
    return this.teamRepo.deleteTeamRun(...args);
  }
  public getGroupConfig(...args: Parameters<TeamRepository['getGroupConfig']>): ReturnType<TeamRepository['getGroupConfig']> {
    return this.teamRepo.getGroupConfig(...args);
  }
  public getGroupPolicy(...args: Parameters<TeamRepository['getGroupPolicy']>): ReturnType<TeamRepository['getGroupPolicy']> {
    return this.teamRepo.getGroupPolicy(...args);
  }
  public setGroupPolicy(...args: Parameters<TeamRepository['setGroupPolicy']>): ReturnType<TeamRepository['setGroupPolicy']> {
    return this.teamRepo.setGroupPolicy(...args);
  }
  public getDiscussionRounds(...args: Parameters<TeamRepository['getDiscussionRounds']>): ReturnType<TeamRepository['getDiscussionRounds']> {
    return this.teamRepo.getDiscussionRounds(...args);
  }
  public setDiscussionRounds(...args: Parameters<TeamRepository['setDiscussionRounds']>): ReturnType<TeamRepository['setDiscussionRounds']> {
    return this.teamRepo.setDiscussionRounds(...args);
  }
  public getGroupBudget(...args: Parameters<TeamRepository['getGroupBudget']>): ReturnType<TeamRepository['getGroupBudget']> {
    return this.teamRepo.getGroupBudget(...args);
  }
  public setGroupBudget(...args: Parameters<TeamRepository['setGroupBudget']>): ReturnType<TeamRepository['setGroupBudget']> {
    return this.teamRepo.setGroupBudget(...args);
  }
  public getThreadArtifact(...args: Parameters<TeamRepository['getThreadArtifact']>): ReturnType<TeamRepository['getThreadArtifact']> {
    return this.teamRepo.getThreadArtifact(...args);
  }
  public setThreadArtifact(...args: Parameters<TeamRepository['setThreadArtifact']>): ReturnType<TeamRepository['setThreadArtifact']> {
    return this.teamRepo.setThreadArtifact(...args);
  }
  public listGroupMembers(...args: Parameters<TeamRepository['listGroupMembers']>): ReturnType<TeamRepository['listGroupMembers']> {
    return this.teamRepo.listGroupMembers(...args);
  }
  public replaceGroupMembers(...args: Parameters<TeamRepository['replaceGroupMembers']>): ReturnType<TeamRepository['replaceGroupMembers']> {
    return this.teamRepo.replaceGroupMembers(...args);
  }
  public createGroupTurn(...args: Parameters<TeamRepository['createGroupTurn']>): ReturnType<TeamRepository['createGroupTurn']> {
    return this.teamRepo.createGroupTurn(...args);
  }
  public updateGroupTurn(...args: Parameters<TeamRepository['updateGroupTurn']>): ReturnType<TeamRepository['updateGroupTurn']> {
    return this.teamRepo.updateGroupTurn(...args);
  }
  public getGroupTurn(...args: Parameters<TeamRepository['getGroupTurn']>): ReturnType<TeamRepository['getGroupTurn']> {
    return this.teamRepo.getGroupTurn(...args);
  }
  public getActiveGroupTurnForThread(...args: Parameters<TeamRepository['getActiveGroupTurnForThread']>): ReturnType<TeamRepository['getActiveGroupTurnForThread']> {
    return this.teamRepo.getActiveGroupTurnForThread(...args);
  }
  public getLatestGroupTurnForThread(...args: Parameters<TeamRepository['getLatestGroupTurnForThread']>): ReturnType<TeamRepository['getLatestGroupTurnForThread']> {
    return this.teamRepo.getLatestGroupTurnForThread(...args);
  }
  public failStaleGroupTurns(...args: Parameters<TeamRepository['failStaleGroupTurns']>): ReturnType<TeamRepository['failStaleGroupTurns']> {
    return this.teamRepo.failStaleGroupTurns(...args);
  }
  public appendChatMessage(...args: Parameters<TeamRepository['appendChatMessage']>): ReturnType<TeamRepository['appendChatMessage']> {
    return this.teamRepo.appendChatMessage(...args);
  }
  public listChatMessages(...args: Parameters<TeamRepository['listChatMessages']>): ReturnType<TeamRepository['listChatMessages']> {
    return this.teamRepo.listChatMessages(...args);
  }
  public updateChatMessageContent(...args: Parameters<TeamRepository['updateChatMessageContent']>): ReturnType<TeamRepository['updateChatMessageContent']> {
    return this.teamRepo.updateChatMessageContent(...args);
  }
  public listPendingCompletionChatMessages(...args: Parameters<TeamRepository['listPendingCompletionChatMessages']>): ReturnType<TeamRepository['listPendingCompletionChatMessages']> {
    return this.teamRepo.listPendingCompletionChatMessages(...args);
  }
  public listRecentChatMessages(...args: Parameters<TeamRepository['listRecentChatMessages']>): ReturnType<TeamRepository['listRecentChatMessages']> {
    return this.teamRepo.listRecentChatMessages(...args);
  }
  public listChatThreads(...args: Parameters<TeamRepository['listChatThreads']>): ReturnType<TeamRepository['listChatThreads']> {
    return this.teamRepo.listChatThreads(...args);
  }
  public deleteChatThread(...args: Parameters<TeamRepository['deleteChatThread']>): ReturnType<TeamRepository['deleteChatThread']> {
    return this.teamRepo.deleteChatThread(...args);
  }
  public getChatThread(...args: Parameters<TeamRepository['getChatThread']>): ReturnType<TeamRepository['getChatThread']> {
    return this.teamRepo.getChatThread(...args);
  }
  public getChatThreadMeta(...args: Parameters<TeamRepository['getChatThreadMeta']>): ReturnType<TeamRepository['getChatThreadMeta']> {
    return this.teamRepo.getChatThreadMeta(...args);
  }
  public getChatThreadMetaBySessionId(...args: Parameters<TeamRepository['getChatThreadMetaBySessionId']>): ReturnType<TeamRepository['getChatThreadMetaBySessionId']> {
    return this.teamRepo.getChatThreadMetaBySessionId(...args);
  }
  public isChatThreadDeleted(threadId: string): boolean {
    return this.teamRepo.isChatThreadDeleted(threadId);
  }
  public markChatThreadDeleted(threadId: string, clearSessionId = false): void {
    this.teamRepo.markChatThreadDeleted(threadId, clearSessionId);
  }
  public setChatThreadSessionId(threadId: string, sessionId: string | null, tenantId?: string | null): void {
    this.teamRepo.setChatThreadSessionId(threadId, sessionId, tenantId);
  }
  public listTasksByChatThreadId(...args: Parameters<SessionRepository['listTasksByChatThreadId']>): ReturnType<SessionRepository['listTasksByChatThreadId']> {
    return this.sessionRepo.listTasksByChatThreadId(...args);
  }
  public rebindChatThreadTasks(...args: Parameters<SessionRepository['rebindChatThreadTasks']>): ReturnType<SessionRepository['rebindChatThreadTasks']> {
    return this.sessionRepo.rebindChatThreadTasks(...args);
  }
  public pruneEmptyAutoSessions(): number {
    return this.sessionRepo.pruneEmptyAutoSessions();
  }
  public upsertChatThreadMeta(...args: Parameters<TeamRepository['upsertChatThreadMeta']>): ReturnType<TeamRepository['upsertChatThreadMeta']> {
    return this.teamRepo.upsertChatThreadMeta(...args);
  }
  public touchChatThreadLastWorkspace(...args: Parameters<TeamRepository['touchChatThreadLastWorkspace']>): ReturnType<TeamRepository['touchChatThreadLastWorkspace']> {
    return this.teamRepo.touchChatThreadLastWorkspace(...args);
  }
  public pruneOldTeamRuns(...args: Parameters<TeamRepository['pruneOldTeamRuns']>): ReturnType<TeamRepository['pruneOldTeamRuns']> {
    return this.teamRepo.pruneOldTeamRuns(...args);
  }

  public createSubagentInstance(
    input: Parameters<SubagentInstanceRepository['create']>[0],
  ): SubagentInstanceRecord {
    return this.subagentInstanceRepo.create(input);
  }
  public getSubagentInstance(instanceId: string): SubagentInstanceRecord | null {
    return this.subagentInstanceRepo.get(instanceId);
  }
  public listSubagentInstancesByThread(
    threadId: string,
    options?: Parameters<SubagentInstanceRepository['listByThread']>[1],
  ): SubagentInstanceRecord[] {
    return this.subagentInstanceRepo.listByThread(threadId, options);
  }
  public markSubagentInstanceUsed(instanceId: string): void {
    this.subagentInstanceRepo.markUsed(instanceId);
  }
  public archiveSubagentInstance(instanceId: string): boolean {
    return this.subagentInstanceRepo.archive(instanceId);
  }
  public deleteSubagentInstancesByThread(threadId: string, tenantId?: string): number {
    return this.subagentInstanceRepo.deleteByThread(threadId, tenantId);
  }
  public pruneSubagentInstances(maxKeep?: number): number {
    return this.subagentInstanceRepo.pruneArchived(maxKeep);
  }

  public createSubagentProposal(
    input: Parameters<SubagentProposalRepository['create']>[0],
  ): SubagentProposalRecord {
    return this.subagentProposalRepo.create(input);
  }
  public getSubagentProposal(proposalId: string): SubagentProposalRecord | null {
    return this.subagentProposalRepo.get(proposalId);
  }
  public listSubagentProposals(
    options?: Parameters<SubagentProposalRepository['list']>[0],
  ): SubagentProposalRecord[] {
    return this.subagentProposalRepo.list(options);
  }
  public claimSubagentProposalDecision(
    proposalId: string,
    decision: SubagentProposalDecision,
    ownerPid?: number | null,
  ): ReturnType<SubagentProposalRepository['claimForDecision']> {
    return this.subagentProposalRepo.claimForDecision(proposalId, decision, ownerPid);
  }
  public appendItemsToPendingSubagentProposal(
    proposalId: string,
    items: SubagentProposalItem[],
    maxItems?: number,
  ): SubagentProposalRecord | null {
    return this.subagentProposalRepo.appendItemsToPendingProposal(proposalId, items, maxItems);
  }
  public setSubagentProposalParentSummary(parentRunId: string, summary: string, originMessageId?: number): void {
    this.subagentProposalRepo.setParentSummary(parentRunId, summary, originMessageId);
  }
  public updateSubagentProposalProgress(
    proposalId: string,
    patch: Parameters<SubagentProposalRepository['updateProgress']>[1],
  ): void {
    this.subagentProposalRepo.updateProgress(proposalId, patch);
  }
  public finishSubagentProposal(
    proposalId: string,
    status: 'completed' | 'failed',
    error?: string | null,
  ): void {
    this.subagentProposalRepo.finish(proposalId, status, error);
  }
  public deleteSubagentProposalsByThread(threadId: string, tenantId?: string): number {
    return this.subagentProposalRepo.deleteByThread(threadId, tenantId);
  }
  public upsertSessionApprovalGrant(input: { threadId: string; kind: string; category: string; tenantId?: string | null; ttlMs?: number }): void {
    this.subagentProposalRepo.upsertSessionGrant(input);
  }
  public hasSessionApprovalGrant(threadId: string, kind: string, category: string, tenantId?: string | null): boolean {
    return this.subagentProposalRepo.hasSessionGrant(threadId, kind, category, tenantId);
  }
  public listSessionApprovalGrants(threadId: string, tenantId?: string | null) {
    return this.subagentProposalRepo.listSessionGrants(threadId, tenantId);
  }
  public clearSessionApprovalGrants(threadId: string, tenantId?: string | null): number {
    return this.subagentProposalRepo.clearSessionGrants(threadId, tenantId);
  }

  public opsGetLedgerByIdempotencyKey(key: string): OpsLedgerRecord | null {
    return this.opsAutonomyRepo.getLedgerByIdempotencyKey(key);
  }
  public opsInsertLedger(rec: Omit<OpsLedgerRecord, 'createdAt'> & { createdAt?: string }): void {
    this.opsAutonomyRepo.insertLedger(rec);
  }
  public opsGetLedger(ledgerId: string): OpsLedgerRecord | null {
    return this.opsAutonomyRepo.getLedger(ledgerId);
  }
  public opsClaimLedgerForExecution(ledgerId: string): boolean {
    return this.opsAutonomyRepo.claimLedgerForExecution(ledgerId);
  }
  public opsFinishLedger(
    ledgerId: string,
    status: 'succeeded' | 'failed' | 'blocked',
    resultJson: unknown,
    verificationJson: unknown,
  ): void {
    this.opsAutonomyRepo.finishLedger(ledgerId, status, resultJson, verificationJson);
  }
  public opsReapStaleExecutingLedger(olderThanIso: string, nowIso?: string): number {
    return this.opsAutonomyRepo.reapStaleExecutingLedger(olderThanIso, nowIso);
  }
  public opsReopenFailedLedger(ledgerId: string): void {
    this.opsAutonomyRepo.reopenFailedLedger(ledgerId);
  }
  public opsListRecentLedger(limit: number, actionKind?: string): OpsLedgerRecord[] {
    return this.opsAutonomyRepo.listRecentLedger(limit, actionKind);
  }
  public opsListRecentTerminalByAction(
    actionKind: string,
    sinceIso: string,
    limit: number,
  ): Array<{ status: 'succeeded' | 'failed'; finishedAt: string | null }> {
    return this.opsAutonomyRepo.listRecentTerminalByAction(actionKind, sinceIso, limit);
  }
  public opsCountAutoAttemptsSince(actionKind: string, targetNodeId: string, sinceIso: string): number {
    return this.opsAutonomyRepo.countAutoAttemptsSince(actionKind, targetNodeId, sinceIso);
  }
  public opsGetCircuit(actionKind: string): OpsCircuitState | null {
    return this.opsAutonomyRepo.getCircuit(actionKind);
  }
  public opsUpsertCircuit(actionKind: string, openUntil: string | null, consecutiveFailures: number): void {
    this.opsAutonomyRepo.upsertCircuit(actionKind, openUntil, consecutiveFailures);
  }
}
