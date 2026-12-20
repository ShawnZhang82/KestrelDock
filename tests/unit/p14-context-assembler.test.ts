import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assembleBoundedContext,
  type ContextEntryInputV1,
} from '../../dispatcher/pro/index.js';

const VALID_SHA = 'a'.repeat(64);

function baseProvenance() {
  return {
    sourceKind: 'agent' as const,
    producerId: 'coding/reviewer',
    createdAt: '2026-12-19T14:00:00Z',
  };
}

test('assembleBoundedContext enforces tenant, run, agent, workflow, and opt-in long-term memory isolation', () => {
  const entries: ContextEntryInputV1[] = [
    {
      id: 'ok_task_artifact',
      scope: 'task',
      tenantId: 'tenant:team-a',
      runId: 'run_1',
      priority: 10,
      provenance: baseProvenance(),
      payload: {
        kind: 'artifact_ref',
        runId: 'run_1',
        artifactName: 'report.md',
        sha256: VALID_SHA,
        summary: 'Audit findings summary',
      },
    },
    {
      id: 'ok_agent_local',
      scope: 'agent_local',
      tenantId: 'tenant:team-a',
      runId: 'run_1',
      agentId: 'coding/reviewer',
      priority: 5,
      provenance: baseProvenance(),
      payload: { kind: 'state_kv', key: 'phase', value: 'review' },
    },
    {
      id: 'ok_workflow_shared',
      scope: 'workflow_shared',
      tenantId: 'tenant:team-a',
      workflowId: 'wf_1',
      priority: 8,
      provenance: baseProvenance(),
      payload: { kind: 'structured_summary', title: 'Step 1', summary: 'Lint clean' },
    },
    {
      id: 'cross_tenant_leak',
      scope: 'task',
      tenantId: 'tenant:team-b',
      runId: 'run_1',
      priority: 99,
      provenance: baseProvenance(),
      payload: { kind: 'structured_summary', title: 'Secret', summary: 'Other customer data' },
    },
    {
      id: 'other_run_item',
      scope: 'task',
      tenantId: 'tenant:team-a',
      runId: 'run_other',
      provenance: baseProvenance(),
      payload: { kind: 'state_kv', key: 'x', value: 1 },
    },
    {
      id: 'other_agent_local',
      scope: 'agent_local',
      tenantId: 'tenant:team-a',
      runId: 'run_1',
      agentId: 'coding/writer',
      provenance: baseProvenance(),
      payload: { kind: 'state_kv', key: 'draft', value: 'private' },
    },
    {
      id: 'other_workflow',
      scope: 'workflow_shared',
      tenantId: 'tenant:team-a',
      workflowId: 'wf_other',
      provenance: baseProvenance(),
      payload: { kind: 'state_kv', key: 'k', value: 'v' },
    },
    {
      id: 'long_term_unapproved',
      scope: 'long_term',
      tenantId: 'tenant:team-a',
      expiresAt: '2026-12-30T00:00:00Z',
      provenance: baseProvenance(),
      payload: { kind: 'structured_summary', title: 'Prefs', summary: 'Opt-in only' },
    },
  ];

  const bundle = assembleBoundedContext(entries, {
    tenantId: 'tenant:team-a',
    runId: 'run_1',
    agentId: 'coding/reviewer',
    workflowId: 'wf_1',
    nowMs: Date.parse('2026-12-19T14:30:00Z'),
  });

  assert.deepEqual(
    bundle.entries.map((e) => e.id),
    ['ok_task_artifact', 'ok_workflow_shared', 'ok_agent_local'],
  );
  const rejMap = new Map(bundle.rejected.map((r) => [r.id, r.reasonCode]));
  assert.equal(rejMap.get('cross_tenant_leak'), 'tenant_mismatch');
  assert.equal(rejMap.get('other_run_item'), 'run_scope_mismatch');
  assert.equal(rejMap.get('other_agent_local'), 'agent_scope_mismatch');
  assert.equal(rejMap.get('other_workflow'), 'workflow_scope_mismatch');
  assert.equal(rejMap.get('long_term_unapproved'), 'long_term_not_enabled');
  assert.equal(bundle.stats.compacted, false);
});

test('assembleBoundedContext compacts oversized entries and drops lower-priority items when over budget', () => {
  const entries: ContextEntryInputV1[] = [
    {
      id: 'high_priority_long',
      scope: 'task',
      tenantId: 'tenant:team-a',
      runId: 'run_1',
      priority: 100,
      provenance: baseProvenance(),
      payload: {
        kind: 'structured_summary',
        title: 'Large summary',
        summary: 'X'.repeat(1000),
      },
    },
    {
      id: 'low_priority_dropped',
      scope: 'task',
      tenantId: 'tenant:team-a',
      runId: 'run_1',
      priority: 1,
      provenance: baseProvenance(),
      payload: {
        kind: 'structured_summary',
        title: 'Overflow',
        summary: 'Y'.repeat(500),
      },
    },
  ];

  const bundle = assembleBoundedContext(entries, {
    tenantId: 'tenant:team-a',
    runId: 'run_1',
    maxEntryBytes: 200,
    maxTotalBytes: 260,
  });

  assert.equal(bundle.entries.length, 1);
  assert.equal(bundle.entries[0]!.id, 'high_priority_long');
  assert.equal(bundle.entries[0]!.truncated, true);
  assert.equal(bundle.stats.truncatedEntries, 1);
  assert.equal(bundle.stats.droppedForBudget, 1);
  assert.equal(bundle.stats.compacted, true);
  assert.ok(bundle.stats.totalBytes <= 260);
  assert.equal(bundle.rejected[0]?.reasonCode, 'budget_exceeded');
});

test('assembleBoundedContext requires expiry for opt-in long-term memory and rejects bad artifact sha256', () => {
  const nowMs = Date.parse('2026-12-19T14:30:00Z');
  const bundle = assembleBoundedContext(
    [
      {
        id: 'lt_ok',
        scope: 'long_term',
        tenantId: 'tenant:team-a',
        expiresAt: '2026-12-25T00:00:00Z',
        provenance: baseProvenance(),
        payload: { kind: 'structured_summary', title: 'Valid memory', summary: 'Keep' },
      },
      {
        id: 'lt_no_exp',
        scope: 'long_term',
        tenantId: 'tenant:team-a',
        provenance: baseProvenance(),
        payload: { kind: 'structured_summary', title: 'No TTL', summary: 'Reject' },
      },
      {
        id: 'lt_expired',
        scope: 'long_term',
        tenantId: 'tenant:team-a',
        expiresAt: '2026-12-19T14:00:00Z',
        provenance: baseProvenance(),
        payload: { kind: 'structured_summary', title: 'Expired', summary: 'Reject' },
      },
      {
        id: 'bad_sha',
        scope: 'task',
        tenantId: 'tenant:team-a',
        runId: 'run_1',
        provenance: baseProvenance(),
        payload: {
          kind: 'artifact_ref',
          runId: 'run_1',
          artifactName: 'a.bin',
          sha256: 'not-a-sha',
          summary: 'Bad hash',
        },
      },
    ],
    {
      tenantId: 'tenant:team-a',
      runId: 'run_1',
      allowLongTermMemory: true,
      nowMs,
    },
  );

  assert.deepEqual(bundle.entries.map((e) => e.id), ['lt_ok']);
  const rejMap = new Map(bundle.rejected.map((r) => [r.id, r.reasonCode]));
  assert.equal(rejMap.get('lt_no_exp'), 'long_term_missing_expiry');
  assert.equal(rejMap.get('lt_expired'), 'expired');
  assert.equal(rejMap.get('bad_sha'), 'invalid_artifact_sha256');
});
