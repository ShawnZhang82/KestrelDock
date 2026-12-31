import type { DatabaseSync } from 'node:sqlite';

/**
 * Initialize KestrelDock SQLite WAL settings, tables, triggers, indexes,
 * and idempotent additive migrations across all persistence domains.
 */
export function initializeStateStoreSchema(db: DatabaseSync): void {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS tasks (
        run_id TEXT PRIMARY KEY,
        batch_id TEXT,
        role TEXT NOT NULL,
        status TEXT NOT NULL,
        task TEXT NOT NULL,
        request_json TEXT NOT NULL,
        affinity_key TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 0,
        timeout_seconds INTEGER NOT NULL,
        pid INTEGER,
        pgid INTEGER,
        worktree_path TEXT,
        source_workspace TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        updated_at TEXT NOT NULL,
        summary TEXT,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        audit_json TEXT,
        audit_context_json TEXT,
        audit_dedupe_key TEXT,
        metrics_json TEXT,
        artifacts_json TEXT,
        approval_status TEXT,
        approval_note TEXT,
        approved_at TEXT,
        review_run_id TEXT,
        task_contract_json TEXT,
        agent_checkpoint_json TEXT,
        agent_plan_json TEXT,
        verification_result_json TEXT,
        recovery_plan_json TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_context_entries (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        tenant_id TEXT,
        run_id TEXT,
        agent_id TEXT,
        workflow_id TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT,
        provenance_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_context_run
        ON agent_context_entries(scope, run_id, priority DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_context_workflow
        ON agent_context_entries(scope, workflow_id, priority DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_context_tenant
        ON agent_context_entries(tenant_id, scope);

      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_tasks_batch ON tasks(batch_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES tasks(run_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_events_run_id ON task_events(run_id, id);
      CREATE INDEX IF NOT EXISTS idx_events_trace_id
        ON task_events(json_extract(payload_json, '$.audit_context.traceId'), id);

      CREATE TABLE IF NOT EXISTS operations_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT,
        event_key TEXT NOT NULL UNIQUE,
        source_event_id INTEGER NOT NULL,
        source_event_type TEXT NOT NULL,
        event_type TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        source TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        occurred_at_ms INTEGER NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        trace_id TEXT,
        correlation_id TEXT,
        related_resources_json TEXT NOT NULL,
        details_json TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operations_events_time ON operations_events(occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_category_time ON operations_events(category, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_severity_time ON operations_events(severity, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_type_time ON operations_events(event_type, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_source_time ON operations_events(source, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_resource_time ON operations_events(resource_kind, resource_id, occurred_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_events_run ON operations_events(run_id, id);
      CREATE INDEX IF NOT EXISTS idx_operations_events_trace ON operations_events(trace_id, id);
      CREATE INDEX IF NOT EXISTS idx_operations_events_node ON operations_events(node_id, id);

      CREATE TABLE IF NOT EXISTS operations_event_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        event_count INTEGER NOT NULL CHECK (event_count >= 0),
        backfill_complete INTEGER NOT NULL DEFAULT 0,
        next_source_event_id INTEGER NOT NULL DEFAULT 1
      );
      INSERT OR IGNORE INTO operations_event_state (id, event_count, backfill_complete) VALUES (1, 0, 0);
      UPDATE operations_event_state SET event_count = (SELECT COUNT(*) FROM operations_events) WHERE id = 1;
      CREATE TRIGGER IF NOT EXISTS trg_operations_events_count_insert
        AFTER INSERT ON operations_events BEGIN
          UPDATE operations_event_state SET event_count = event_count + 1 WHERE id = 1;
        END;
      CREATE TRIGGER IF NOT EXISTS trg_operations_events_count_delete
        AFTER DELETE ON operations_events BEGIN
          UPDATE operations_event_state SET event_count = event_count - 1 WHERE id = 1;
        END;

      CREATE TABLE IF NOT EXISTS operations_incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT,
        incident_key TEXT NOT NULL,
        title_code TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        run_id TEXT NOT NULL DEFAULT '',
        node_id TEXT NOT NULL,
        trace_id TEXT,
        correlation_id TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        occurrence_count INTEGER NOT NULL CHECK (occurrence_count >= 1),
        acknowledged_at TEXT,
        acknowledged_by TEXT,
        resolved_at TEXT,
        resolved_by TEXT,
        resolution_code TEXT,
        first_event_key TEXT NOT NULL,
        last_event_key TEXT NOT NULL,
        evidence_json TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_incidents_active_key
        ON operations_incidents(incident_key) WHERE status IN ('open', 'acknowledged');
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_status_id ON operations_incidents(status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_category_status ON operations_incidents(category, status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_severity_status ON operations_incidents(severity, status, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_resource ON operations_incidents(resource_kind, resource_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_run ON operations_incidents(run_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_node ON operations_incidents(node_id, id DESC);
      CREATE TABLE IF NOT EXISTS operations_incident_state (id INTEGER PRIMARY KEY CHECK (id = 1), backfill_complete INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO operations_incident_state (id, backfill_complete) VALUES (1, 0);

      CREATE TABLE IF NOT EXISTS operation_proposals (
        proposal_id TEXT PRIMARY KEY,
        tenant_id TEXT,
        proposal_json TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        valid_until TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'superseded', 'expired')),
        approved_by TEXT,
        approved_at TEXT,
        policy_version TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_operation_proposals_status_time
        ON operation_proposals(status, generated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_operation_proposals_expiry
        ON operation_proposals(valid_until);

      CREATE TABLE IF NOT EXISTS operation_runbook_executions (
        execution_id TEXT PRIMARY KEY,
        tenant_id TEXT,
        proposal_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        runbook_id TEXT NOT NULL CHECK (runbook_id = 'set_role_concurrency_limit'),
        node_id TEXT NOT NULL,
        role_key TEXT NOT NULL,
        previous_limit INTEGER NOT NULL,
        target_limit INTEGER NOT NULL,
        previous_override INTEGER,
        approved_by TEXT NOT NULL,
        executed_by TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'applied', 'rolled_back', 'failed')),
        started_at TEXT NOT NULL,
        applied_at TEXT,
        rolled_back_at TEXT,
        rollback_by TEXT,
        last_error_code TEXT,
        UNIQUE(proposal_id, fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_operation_runbook_executions_status_time
        ON operation_runbook_executions(status, started_at DESC);

      CREATE TABLE IF NOT EXISTS metric_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        schema_version INTEGER NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        value REAL NOT NULL,
        unit TEXT NOT NULL,
        subject_kind TEXT NOT NULL,
        subject_id TEXT NOT NULL,
        sampled_at TEXT NOT NULL,
        sampled_at_ms INTEGER NOT NULL,
        sample_bucket_ms INTEGER,
        source TEXT NOT NULL,
        confidence TEXT NOT NULL,
        attribution TEXT NOT NULL,
        freshness_ttl_ms INTEGER,
        context_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_metric_samples_name_time
        ON metric_samples(name, sampled_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_metric_samples_subject_time
        ON metric_samples(subject_kind, subject_id, sampled_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_metric_samples_time
        ON metric_samples(sampled_at_ms DESC, id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_metric_samples_gauge_bucket
        ON metric_samples(name, subject_kind, subject_id, sample_bucket_ms)
        WHERE kind = 'gauge';

      CREATE TABLE IF NOT EXISTS metric_sample_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sample_count INTEGER NOT NULL CHECK (sample_count >= 0)
      );
      INSERT OR IGNORE INTO metric_sample_state (id, sample_count)
        SELECT 1, COUNT(*) FROM metric_samples;
      CREATE TRIGGER IF NOT EXISTS trg_metric_samples_count_insert
        AFTER INSERT ON metric_samples BEGIN
          UPDATE metric_sample_state SET sample_count = sample_count + 1 WHERE id = 1;
        END;
      CREATE TRIGGER IF NOT EXISTS trg_metric_samples_count_delete
        AFTER DELETE ON metric_samples BEGIN
          UPDATE metric_sample_state SET sample_count = sample_count - 1 WHERE id = 1;
        END;

      CREATE TABLE IF NOT EXISTS agent_workflows (
        workflow_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        tenant_id TEXT,
        status TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        max_parallel INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_workflow_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (workflow_id) REFERENCES agent_workflows(workflow_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_agent_workflow_events ON agent_workflow_events(workflow_id, id);

      CREATE TABLE IF NOT EXISTS agent_registry_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        from_version TEXT,
        to_version TEXT,
        reason TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_registry_events ON agent_registry_events(agent_id, id);

      CREATE TABLE IF NOT EXISTS workflow_catalog_versions (
        workflow_id TEXT NOT NULL,
        version TEXT NOT NULL,
        state TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0,
        tenant_id TEXT,
        definition_json TEXT NOT NULL,
        definition_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        validated_at TEXT,
        published_at TEXT,
        deprecated_at TEXT,
        deprecation_reason TEXT,
        archived_at TEXT,
        PRIMARY KEY (workflow_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_catalog_active
        ON workflow_catalog_versions(workflow_id, active);
      CREATE INDEX IF NOT EXISTS idx_workflow_catalog_tenant
        ON workflow_catalog_versions(tenant_id, workflow_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS workflow_catalog_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workflow_id TEXT NOT NULL,
        version TEXT NOT NULL,
        action TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        actor TEXT NOT NULL,
        reason TEXT,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_catalog_events
        ON workflow_catalog_events(workflow_id, id);

      CREATE TABLE IF NOT EXISTS workflow_runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        pinned_version TEXT NOT NULL,
        tenant_id TEXT,
        trace_id TEXT NOT NULL,
        parent_run_id TEXT,
        session_id TEXT,
        chat_thread_id TEXT,
        status TEXT NOT NULL,
        inputs_json TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        stages_json TEXT NOT NULL,
        outputs_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_wf
        ON workflow_runs(workflow_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_tenant
        ON workflow_runs(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_workflow_runs_status
        ON workflow_runs(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS workflow_run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES workflow_runs(run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_run_events
        ON workflow_run_events(run_id, id);

      CREATE TABLE IF NOT EXISTS workflow_artifacts (
        artifact_id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        uri TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        producer_json TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        retention_class TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        workspace_id TEXT,
        data_policy TEXT NOT NULL,
        trust_zone TEXT NOT NULL,
        strict_local_only INTEGER NOT NULL DEFAULT 0,
        parent_artifact_ids_json TEXT NOT NULL,
        validation_evidence_ids_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_artifacts_run
        ON workflow_artifacts(run_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_workflow_artifacts_tenant
        ON workflow_artifacts(tenant_id, workflow_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        work_mode TEXT NOT NULL DEFAULT 'session',
        project_id TEXT NULL,
        client_id TEXT NULL,
        tenant_id TEXT NULL,
        default_node_id TEXT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NULL,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_updated
        ON sessions(archived, pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_tenant
        ON sessions(tenant_id, updated_at DESC);

      -- P35: Resident & Scheduled Agents + Persistent Agent Memory
      CREATE TABLE IF NOT EXISTS agent_schedules (
        schedule_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        target_version TEXT NULL,
        task_prompt TEXT NULL,
        inputs_json TEXT NOT NULL DEFAULT '{}',
        trigger_kind TEXT NOT NULL,
        cron_expr TEXT NULL,
        interval_seconds INTEGER NULL,
        event_type TEXT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        preflight_tool TEXT NULL,
        preflight_args_json TEXT NOT NULL DEFAULT '{}',
        memory_namespace TEXT NOT NULL,
        overlap_policy TEXT NOT NULL DEFAULT 'skip',
        misfire_policy TEXT NOT NULL DEFAULT 'skip_stale',
        max_daily_runs INTEGER NOT NULL DEFAULT 24,
        daily_token_budget INTEGER NULL,
        max_consecutive_failures INTEGER NOT NULL DEFAULT 3,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        circuit_state TEXT NOT NULL DEFAULT 'closed',
        circuit_opened_at TEXT NULL,
        last_run_at TEXT NULL,
        next_run_at TEXT NULL,
        last_run_id TEXT NULL,
        last_status TEXT NULL,
        last_preflight_skipped_at TEXT NULL,
        tenant_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_schedules_due
        ON agent_schedules(enabled, circuit_state, next_run_at);
      CREATE INDEX IF NOT EXISTS idx_agent_schedules_tenant
        ON agent_schedules(tenant_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_schedules_event
        ON agent_schedules(enabled, trigger_kind, event_type);

      CREATE TABLE IF NOT EXISTS agent_schedule_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_seq_id TEXT NOT NULL UNIQUE,
        schedule_id TEXT NOT NULL,
        trigger_reason TEXT NOT NULL,
        status TEXT NOT NULL,
        preflight_result_json TEXT NULL,
        dispatched_run_id TEXT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        summary TEXT NULL,
        tenant_id TEXT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_schedule_runs_sched
        ON agent_schedule_runs(schedule_id, started_at DESC);

      CREATE TABLE IF NOT EXISTS agent_memory_entries (
        tenant_scope TEXT NOT NULL DEFAULT '',
        namespace TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'episodic',
        status TEXT NOT NULL DEFAULT 'active',
        value_json TEXT NOT NULL,
        summary TEXT NULL,
        tenant_id TEXT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NULL,
        PRIMARY KEY (tenant_scope, namespace, entry_key)
      );

      CREATE INDEX IF NOT EXISTS idx_agent_memory_tenant
        ON agent_memory_entries(tenant_id, namespace);

      -- P38: Agent Teams (Workgroups), Multi-Team Arena Runs & Command Center Chat Threads
      CREATE TABLE IF NOT EXISTS agent_teams (
        team_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NULL,
        coordination_mode TEXT NOT NULL DEFAULT 'collaborative',
        lead_agent_id TEXT NULL,
        lead_role_id TEXT NULL,
        members_json TEXT NOT NULL DEFAULT '[]',
        shared_instructions TEXT NULL,
        default_group_policy TEXT NOT NULL DEFAULT 'smart_host',
        tenant_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_teams_tenant
        ON agent_teams(tenant_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_team_runs (
        team_run_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'single_team',
        thread_id TEXT NULL,
        prompt TEXT NOT NULL,
        team_ids_json TEXT NOT NULL DEFAULT '[]',
        judge_agent_id TEXT NULL,
        judge_role_id TEXT NULL,
        rubric_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'running',
        results_json TEXT NOT NULL DEFAULT '{}',
        judge_verdict_json TEXT NULL,
        human_winner_team_id TEXT NULL,
        human_winner_note TEXT NULL,
        tenant_id TEXT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT NULL,
        archived INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_agent_team_runs_tenant
        ON agent_team_runs(tenant_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS agent_chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        title TEXT NULL,
        target_kind TEXT NOT NULL DEFAULT 'agent',
        target_id TEXT NOT NULL,
        sender_role TEXT NOT NULL,
        sender_label TEXT NULL,
        content TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        tenant_id TEXT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_chat_thread
        ON agent_chat_messages(thread_id, id ASC);
      CREATE INDEX IF NOT EXISTS idx_agent_chat_tenant
        ON agent_chat_messages(tenant_id, id DESC);

      -- P44: Fleet Ops autonomy ledger (idempotent action records) and per-action circuit state.
      CREATE TABLE IF NOT EXISTS ops_autonomy_ledger (
        ledger_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        action_kind TEXT NOT NULL,
        target_node_id TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('auto', 'require_approval', 'blocked')),
        status TEXT NOT NULL CHECK (status IN ('pending_decision', 'awaiting_approval', 'executing', 'succeeded', 'failed', 'blocked')),
        reasons_json TEXT NOT NULL,
        params_json TEXT NOT NULL,
        result_json TEXT,
        verification_json TEXT,
        workflow_run_id TEXT,
        approval_node_id TEXT,
        initiator TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ops_autonomy_ledger_kind_status_time
        ON ops_autonomy_ledger(action_kind, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ops_autonomy_ledger_kind_node_time
        ON ops_autonomy_ledger(action_kind, target_node_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS ops_autonomy_circuit (
        action_kind TEXT PRIMARY KEY,
        open_until TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      );
    `);

    // Safe forward-compatible migration for existing normalized event state rows.
    const operationsStateCols = db.prepare('PRAGMA table_info(operations_event_state)').all() as unknown as Array<{ name: string }>;
    if (!operationsStateCols.some((column) => column.name === 'next_source_event_id')) {
      db.exec('ALTER TABLE operations_event_state ADD COLUMN next_source_event_id INTEGER NOT NULL DEFAULT 1');
    }
    db.exec(`UPDATE operations_event_state SET next_source_event_id = MAX(
      next_source_event_id,
      (SELECT COALESCE(MAX(id), 0) + 1 FROM task_events),
      (SELECT COALESCE(MAX(source_event_id), 0) + 1 FROM operations_events)
    ) WHERE id = 1`);

    // Safe forward-compatible column migration for existing SQLite databases
    const cols = db.prepare('PRAGMA table_info(tasks)').all() as unknown as Array<{
      name: string;
    }>;
    const colSet = new Set(cols.map((c) => c.name));
    for (const [col, type] of [
      ['approval_status', 'TEXT'],
      ['approval_note', 'TEXT'],
      ['approved_at', 'TEXT'],
      ['review_run_id', 'TEXT'],
      ['audit_context_json', 'TEXT'],
      ['audit_dedupe_key', 'TEXT'],
      ['task_contract_json', 'TEXT'],
      ['agent_checkpoint_json', 'TEXT'],
      ['agent_plan_json', 'TEXT'],
      ['verification_result_json', 'TEXT'],
      ['recovery_plan_json', 'TEXT'],
      ['session_id', 'TEXT'],
    ] as const) {
      if (!colSet.has(col)) {
        db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${type}`);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id, created_at ASC)');
    // Operations resources share the authenticated Gateway Tenant boundary. Older rows
    // remain platform/unowned unless a normalized event can be linked to a Task whose
    // persisted audit context contains an explicit Tenant ID. Never infer ownership
    // from event JSON or caller-controlled resource fields.
    for (const table of ['operations_events', 'operations_incidents', 'operation_proposals', 'operation_runbook_executions']) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{ name: string }>;
      if (!columns.some((column) => column.name === 'tenant_id')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT`);
      }
    }
    db.exec(`
      UPDATE operations_events
      SET tenant_id = (
        SELECT json_extract(tasks.audit_context_json, '$.tenantId')
        FROM tasks WHERE tasks.run_id = operations_events.run_id
          AND tasks.audit_context_json IS NOT NULL AND json_valid(tasks.audit_context_json)
      )
      WHERE tenant_id IS NULL AND run_id <> ''
    `);
    db.exec(`
      UPDATE operations_incidents
      SET tenant_id = (SELECT tenant_id FROM operations_events WHERE event_key = operations_incidents.first_event_key)
      WHERE tenant_id IS NULL
    `);
    // Replace the old global active-incident uniqueness rule with separate platform
    // and per-Tenant scopes. NULL remains a single platform namespace.
    db.exec(`
      DROP INDEX IF EXISTS idx_operations_incidents_active_key;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_incidents_active_platform_key
        ON operations_incidents(incident_key) WHERE tenant_id IS NULL AND status IN ('open', 'acknowledged');
      CREATE UNIQUE INDEX IF NOT EXISTS idx_operations_incidents_active_tenant_key
        ON operations_incidents(tenant_id, incident_key) WHERE tenant_id IS NOT NULL AND status IN ('open', 'acknowledged');
      CREATE INDEX IF NOT EXISTS idx_operations_events_tenant_id ON operations_events(tenant_id, id);
      CREATE INDEX IF NOT EXISTS idx_operations_incidents_tenant_id ON operations_incidents(tenant_id, id DESC);
      CREATE INDEX IF NOT EXISTS idx_operation_proposals_tenant_time ON operation_proposals(tenant_id, generated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_operation_runbook_executions_tenant_time ON operation_runbook_executions(tenant_id, started_at DESC);
    `);

    const workflowCols = db.prepare('PRAGMA table_info(agent_workflows)').all() as unknown as Array<{ name: string }>;
    if (!workflowCols.some((column) => column.name === 'tenant_id')) {
      db.exec('ALTER TABLE agent_workflows ADD COLUMN tenant_id TEXT');
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_agent_workflows_tenant_created
      ON agent_workflows(tenant_id, created_at DESC, workflow_id DESC)`);

    // P37.1: Forward-compatible migration for workflow Shared Blackboard (CAS optimistic locking)
    const wfRunCols = db.prepare('PRAGMA table_info(workflow_runs)').all() as unknown as Array<{ name: string }>;
    if (!wfRunCols.some((column) => column.name === 'blackboard_json')) {
      db.exec('ALTER TABLE workflow_runs ADD COLUMN blackboard_json TEXT');
    }
    if (!wfRunCols.some((column) => column.name === 'session_id')) {
      db.exec('ALTER TABLE workflow_runs ADD COLUMN session_id TEXT');
    }
    if (!wfRunCols.some((column) => column.name === 'chat_thread_id')) {
      db.exec('ALTER TABLE workflow_runs ADD COLUMN chat_thread_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_workflow_runs_session ON workflow_runs(session_id, created_at DESC)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_workflow_runs_chat_thread ON workflow_runs(chat_thread_id, created_at DESC)');
    const teamRunCols = db.prepare('PRAGMA table_info(agent_team_runs)').all() as unknown as Array<{ name: string }>;
    if (teamRunCols.length > 0 && !teamRunCols.some((column) => column.name === 'archived')) {
      db.exec('ALTER TABLE agent_team_runs ADD COLUMN archived INTEGER NOT NULL DEFAULT 0');
    }

    // BUG-011: Forward-compatible migration for tenant-partitioned agent_memory_entries PK
    const memCols = db.prepare('PRAGMA table_info(agent_memory_entries)').all() as unknown as Array<{ name: string }>;
    if (memCols.length > 0 && !memCols.some((column) => column.name === 'tenant_scope')) {
      db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE agent_memory_entries_v2 (
          tenant_scope TEXT NOT NULL DEFAULT '',
          namespace TEXT NOT NULL,
          entry_key TEXT NOT NULL,
          kind TEXT NOT NULL DEFAULT 'episodic',
          value_json TEXT NOT NULL,
          summary TEXT NULL,
          tenant_id TEXT NULL,
          updated_at TEXT NOT NULL,
          expires_at TEXT NULL,
          PRIMARY KEY (tenant_scope, namespace, entry_key)
        );
        INSERT OR REPLACE INTO agent_memory_entries_v2 (
          tenant_scope, namespace, entry_key, kind, value_json, summary, tenant_id, updated_at, expires_at
        )
        SELECT
          COALESCE(tenant_id, ''), namespace, entry_key, kind, value_json, summary, tenant_id, updated_at, expires_at
        FROM agent_memory_entries;
        DROP TABLE agent_memory_entries;
        ALTER TABLE agent_memory_entries_v2 RENAME TO agent_memory_entries;
        COMMIT;
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_agent_memory_ns_scoped
        ON agent_memory_entries(tenant_scope, namespace, kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_memory_tenant
        ON agent_memory_entries(tenant_id, namespace);
    `);

    // P53.4: Forward-compatible status column + SQLite FTS5 index for three-tier memory retrieval
    const memColsAfter = db.prepare('PRAGMA table_info(agent_memory_entries)').all() as unknown as Array<{ name: string }>;
    if (memColsAfter.length > 0 && !memColsAfter.some((column) => column.name === 'status')) {
      db.exec(`ALTER TABLE agent_memory_entries ADD COLUMN status TEXT NOT NULL DEFAULT 'active';`);
    }
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS agent_memory_fts USING fts5(
          tenant_scope UNINDEXED,
          namespace UNINDEXED,
          entry_key UNINDEXED,
          kind UNINDEXED,
          status UNINDEXED,
          searchable_text
        );
      `);
    } catch {
      // Gracefully degrade when SQLite build lacks FTS5
    }

    // Backfill contexts from the previous schema only when their scope is unique.
    // Older batch dispatches could share one correlation across siblings; keep those
    // legacy rows unkeyed rather than retroactively merging distinct tasks.
    db.exec(`
      UPDATE tasks AS target
      SET audit_dedupe_key = json_array(
        json_extract(target.audit_context_json, '$.initiator'),
        COALESCE(json_extract(target.audit_context_json, '$.initiatorId'), ''),
        json_extract(target.audit_context_json, '$.correlationId')
      )
      WHERE target.audit_context_json IS NOT NULL
        AND target.audit_dedupe_key IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM tasks AS other
          WHERE other.run_id <> target.run_id
            AND other.audit_context_json IS NOT NULL
            AND json_extract(other.audit_context_json, '$.initiator') = json_extract(target.audit_context_json, '$.initiator')
            AND COALESCE(json_extract(other.audit_context_json, '$.initiatorId'), '') = COALESCE(json_extract(target.audit_context_json, '$.initiatorId'), '')
            AND json_extract(other.audit_context_json, '$.correlationId') = json_extract(target.audit_context_json, '$.correlationId')
        )
    `);
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_audit_dedupe_key ON tasks(audit_dedupe_key) WHERE audit_dedupe_key IS NOT NULL',
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_tasks_trace_id ON tasks(json_extract(audit_context_json, '$.traceId'), created_at, run_id)",
    );
    db.exec(`
      CREATE TABLE IF NOT EXISTS subagent_instances (
        instance_id TEXT PRIMARY KEY,
        thread_id TEXT,
        origin_run_id TEXT,
        tenant_id TEXT,
        base_role TEXT NOT NULL,
        label TEXT NOT NULL,
        spec_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_subagent_instances_thread
        ON subagent_instances(thread_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_subagent_instances_tenant
        ON subagent_instances(tenant_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS subagent_proposals (
        proposal_id TEXT PRIMARY KEY,
        thread_id TEXT,
        parent_run_id TEXT NOT NULL,
        parent_agent_id TEXT,
        parent_role TEXT NOT NULL,
        tenant_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        decision TEXT,
        policy TEXT NOT NULL,
        reason TEXT NOT NULL,
        items_json TEXT NOT NULL,
        original_request TEXT NOT NULL,
        parent_summary TEXT,
        workspace TEXT,
        origin_message_id INTEGER,
        synthesis_run_id TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT,
        finished_at TEXT,
        owner_pid INTEGER,
        selection_mode TEXT NOT NULL DEFAULT 'multi'
      );
      CREATE INDEX IF NOT EXISTS idx_subagent_proposals_thread
        ON subagent_proposals(thread_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_subagent_proposals_parent
        ON subagent_proposals(parent_run_id);

      CREATE TABLE IF NOT EXISTS agent_chat_thread_meta (
        thread_id TEXT PRIMARY KEY,
        tenant_id TEXT,
        title_override TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        project_id TEXT,
        last_workspace TEXT,
        discussion_rounds INTEGER,
        active_artifact_path TEXT,
        active_artifact_version INTEGER,
        artifact_stage TEXT,
        active_artifact_workspace TEXT,
        archived_at TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_thread_meta_tenant
        ON agent_chat_thread_meta(tenant_id, archived, updated_at DESC);

      CREATE TABLE IF NOT EXISTS agent_chat_group_members (
        thread_id TEXT NOT NULL,
        member_key TEXT NOT NULL,
        agent_id TEXT NULL,
        role_id TEXT NOT NULL,
        label TEXT NOT NULL,
        responsibility TEXT NULL,
        worker_ref TEXT NULL,
        node_id TEXT NULL,
        remote_agent_id TEXT NULL,
        is_coordinator INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, member_key)
      );
      CREATE INDEX IF NOT EXISTS idx_group_members_thread
        ON agent_chat_group_members(thread_id, sort_order);

      CREATE TABLE IF NOT EXISTS agent_chat_group_turns (
        turn_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        tenant_id TEXT NULL,
        prompt TEXT NOT NULL,
        mention_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'running',
        mode TEXT NOT NULL DEFAULT 'host_plan',
        stage TEXT NOT NULL DEFAULT 'planning',
        plan_json TEXT NULL,
        error TEXT NULL,
        owner_pid INTEGER NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_turns_thread
        ON agent_chat_group_turns(thread_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS session_approval_grants (
        thread_id TEXT NOT NULL,
        grant_kind TEXT NOT NULL,
        category TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (thread_id, grant_kind, category, tenant_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_approval_grants_expiry
        ON session_approval_grants(expires_at);
    `);
    const teamColsForPolicy = db.prepare('PRAGMA table_info(agent_teams)').all() as unknown as Array<{ name: string }>;
    if (teamColsForPolicy.length > 0 && !teamColsForPolicy.some((c) => c.name === 'default_group_policy')) {
      db.exec("ALTER TABLE agent_teams ADD COLUMN default_group_policy TEXT NOT NULL DEFAULT 'smart_host'");
    }
    const threadMetaColsForGroup = db.prepare('PRAGMA table_info(agent_chat_thread_meta)').all() as unknown as Array<{ name: string }>;
    if (threadMetaColsForGroup.length > 0 && !threadMetaColsForGroup.some((c) => c.name === 'group_policy')) {
      db.exec("ALTER TABLE agent_chat_thread_meta ADD COLUMN group_policy TEXT NOT NULL DEFAULT 'smart_host'");
    }
    if (threadMetaColsForGroup.length > 0 && !threadMetaColsForGroup.some((c) => c.name === 'discussion_rounds')) {
      db.exec('ALTER TABLE agent_chat_thread_meta ADD COLUMN discussion_rounds INTEGER');
    }
    for (const [colName, colType] of [
      ['active_artifact_path', 'TEXT'],
      ['active_artifact_version', 'INTEGER'],
      ['artifact_stage', 'TEXT'],
      ['active_artifact_workspace', 'TEXT'],
      ['budget_json', 'TEXT'],
    ] as const) {
      if (threadMetaColsForGroup.length > 0 && !threadMetaColsForGroup.some((c) => c.name === colName)) {
        db.exec(`ALTER TABLE agent_chat_thread_meta ADD COLUMN ${colName} ${colType}`);
      }
    }
    const groupTurnCols = db.prepare('PRAGMA table_info(agent_chat_group_turns)').all() as unknown as Array<{ name: string }>;
    if (groupTurnCols.length > 0 && !groupTurnCols.some((c) => c.name === 'tenant_id')) {
      db.exec('ALTER TABLE agent_chat_group_turns ADD COLUMN tenant_id TEXT NULL');
    }
    const groupMemberCols = db.prepare('PRAGMA table_info(agent_chat_group_members)').all() as unknown as Array<{ name: string }>;
    if (groupMemberCols.length > 0 && !groupMemberCols.some((c) => c.name === 'node_id')) {
      db.exec('ALTER TABLE agent_chat_group_members ADD COLUMN node_id TEXT NULL');
    }
    if (groupMemberCols.length > 0 && !groupMemberCols.some((c) => c.name === 'remote_agent_id')) {
      db.exec('ALTER TABLE agent_chat_group_members ADD COLUMN remote_agent_id TEXT NULL');
    }
    const threadMetaCols = db.prepare('PRAGMA table_info(agent_chat_thread_meta)').all() as unknown as Array<{ name: string }>;
    if (!threadMetaCols.some((c) => c.name === 'session_id')) {
      db.exec('ALTER TABLE agent_chat_thread_meta ADD COLUMN session_id TEXT');
    }
    if (!threadMetaCols.some((c) => c.name === 'deleted_at')) {
      db.exec('ALTER TABLE agent_chat_thread_meta ADD COLUMN deleted_at TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_chat_thread_meta_session ON agent_chat_thread_meta(session_id)');

    const subagentProposalCols = db.prepare('PRAGMA table_info(subagent_proposals)').all() as unknown as Array<{ name: string }>;
    if (!subagentProposalCols.some((c) => c.name === 'owner_pid')) {
      db.exec('ALTER TABLE subagent_proposals ADD COLUMN owner_pid INTEGER');
    }
    if (!subagentProposalCols.some((c) => c.name === 'selection_mode')) {
      db.exec("ALTER TABLE subagent_proposals ADD COLUMN selection_mode TEXT NOT NULL DEFAULT 'multi'");
    }

    // P44: forward-compatible guards for the ops autonomy tables. New tables are
    // created by CREATE TABLE IF NOT EXISTS above; the PRAGMA checks only cover
    // additive column drift for databases created by older builds.
    const opsLedgerCols = db.prepare('PRAGMA table_info(ops_autonomy_ledger)').all() as unknown as Array<{ name: string }>;
    if (opsLedgerCols.length > 0) {
      const opsLedgerColSet = new Set(opsLedgerCols.map((c) => c.name));
      for (const [col, type] of [
        ['target_node_id', 'TEXT'],
        ['workflow_run_id', 'TEXT'],
        ['approval_node_id', 'TEXT'],
        ['started_at', 'TEXT'],
      ] as const) {
        if (!opsLedgerColSet.has(col)) {
          db.exec(`ALTER TABLE ops_autonomy_ledger ADD COLUMN ${col} ${type}`);
        }
      }
    }
    const opsCircuitCols = db.prepare('PRAGMA table_info(ops_autonomy_circuit)').all() as unknown as Array<{ name: string }>;
    if (opsCircuitCols.length > 0 && !opsCircuitCols.some((c) => c.name === 'open_until')) {
      db.exec('ALTER TABLE ops_autonomy_circuit ADD COLUMN open_until TEXT');
    }
}
