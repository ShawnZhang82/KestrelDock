# KestrelDock Agent Quality Metrics (P11.5)

## Purpose and endpoints

P11.5 exposes an evidence-based, read-only report for Agent execution cohorts:

- Web: `GET /api/agents/quality`
- MCP: `get_agent_quality_report`

Supported filters and bounds:

| Parameter | Meaning | Default / range |
|---|---|---|
| `days` | Observation window | 30; 1–365 |
| `agent_id` | Exact logical Agent ID | Optional |
| `task_class` | Canonical Role ID (`group/role`) or Role group | Optional |
| `difficulty_band` | `low`, `medium`, `high` or `unclassified` | Optional |
| `min_sample_size` | Minimum evidence count for rates/percentiles | 10; 5–100 |
| `limit` | Maximum local samples to scan | 2000; 100–5000 |

The report is scoped to `local_task_store`. Only tasks with an explicit `agent_route_selected` audit event are attributable to an Agent. Historical tasks without that event and remote Worker tasks not persisted in the Hub's local task store are not silently assigned to an Agent.

## Cohorts and attribution

Each cohort is keyed by:

- Agent ID and the Agent version captured at dispatch time (`unknown` for older events without a version snapshot).
- Canonical Role ID and Role group.
- Difficulty band and its source.

`task_difficulty` accepts `low`, `medium` or `high`. It is caller-declared metadata, not an objective model assessment; KestrelDock never infers difficulty from task text. Missing values are reported as `unclassified` / `not_provided` (or `unknown` for legacy events).

## Metric definitions

- `sample_size` counts terminal tasks in the cohort, including cancelled tasks.
- `completed_tasks` is succeeded + failed + timed-out. Cancelled tasks are reported separately and excluded from success/failure denominators.
- `success_rate` = succeeded / completed tasks. `failure_rate` = (failed + timed-out) / completed tasks.
- Retry count is derived from recorded task attempts (`attempts > 1`); retry rate is retried completed tasks / completed tasks.
- Total latency uses `TaskMetrics.totalMs`; when unavailable, recorded creation-to-finish timestamps are used and identified as timestamp fallback. Queue/runtime percentiles use only their corresponding measured `TaskMetrics` fields.
- Usage totals are recorded prompt/completion/cached/reasoning tokens and model/tool calls. They are usage counts, not currency.
- Rates and latency percentiles remain `null` until their required sample count reaches `min_sample_size`. Tester pass rate and patch approval rate have their own evidence counts and suppression flags.

## Test evidence

A test-run pass rate is reported only for the canonical `coding/tester` Role with the `hybrid_two_stage` adapter and a structurally valid result matching `schemas/tester-result.json`. `test_runs` counts Tester invocations, not individual test cases. A generic task's `succeeded` status is not treated as a test pass. Invalid or inconsistent Tester evidence is excluded and counted separately.

## Patch approvals

The approval fields represent patch approval workflow outcomes only: approved, rejected and pending approval. `approval_rate` uses approved / (approved + rejected) and is labelled `patch_approval_only`; it is not a general quality score or reviewer satisfaction metric.

## Explicitly unavailable metrics

- USD cost is `null` with `unavailable_no_rate_card`: no model/provider price schedule is configured, so token counts are not converted into fabricated costs.
- CPU time, GPU time and peak task memory are `null` with `unavailable_no_task_level_attribution`: current resource profiles describe nodes, not per-task consumption.
- No overall score, ranking or leaderboard is produced.

## Privacy and bounded reads

The sampler reads only status/timestamp/attempt/metrics/audit/result/approval fields and the route event. It does not return task text, request JSON, tool arguments, Worker commands/environment, prompts, credentials or raw Tester failure details. The read is capped at 5000 samples; `samples_truncated` indicates that the bound was reached. Cohort filters do not change the underlying local-store scope.
