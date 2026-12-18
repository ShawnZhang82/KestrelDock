# KestrelDock Agent Workflows (P11.4)

## Purpose

An Agent workflow is a bounded directed acyclic graph (DAG) of Agent tasks. A node starts only after every declared dependency has succeeded. Each node selects exactly one logical Agent with `agent_id` or supplies `agent_requirements`; it does not declare execution permissions directly. The selected Agent is resolved to its canonical Role and the normal Role/Worker permission, data-policy and sandbox checks remain in force.

## Example specification

```json
{
  "version": 1,
  "name": "repository-review",
  "max_parallel": 2,
  "failure_policy": "stop",
  "nodes": [
    {
      "id": "snapshot",
      "agent_id": "builtin:general/tool_runner",
      "task": "Create a read-only repository snapshot",
      "inputs": { "workspace": "/workspace/project", "tool": "repo_snapshot" }
    },
    {
      "id": "review",
      "agent_requirements": {
        "task_class": "general/tool_runner",
        "required_tools": ["repo_snapshot"],
        "verify": false
      },
      "task": "Review the repository using the completed snapshot",
      "depends_on": ["snapshot"],
      "inputs": { "workspace": "/workspace/project", "tool": "repo_snapshot" }
    }
  ]
}
```

Each node must supply exactly one of `agent_id` or `agent_requirements`. A top-level Role, tool grant, permission tier or backend override is not accepted in the node specification. The canonical Role is selected from the Agent registry and then re-validated by the ordinary dispatcher.

## Bounds and validation

- Maximum 32 nodes and 128 dependency edges; node IDs are unique slugs.
- The graph is validated for unknown/self/duplicate dependencies and cycles before a workflow row is created. A deterministic topological order is used for scheduling.
- `max_parallel` is 1–8 (default 2). A node is not released until all dependencies are `succeeded`.
- Each node's serialized `inputs` is limited to 32 KiB. Dependency handoff is compacted to a maximum of 12 KiB; an individual dependency result is only included when it fits the 4 KiB result cap. Summaries are truncated and artifacts are represented by names/MIME types, not file contents.
- Input objects are strict and include only the regular dispatch input fields. `inputs.extra.kestreldock_workflow` is reserved for trusted internal handoff and caller attempts to populate it are rejected.

## Failure policy and node states

Node state is one of `pending`, `queued`, `running`, `succeeded`, `failed`, `cancelled` or `blocked`.

`failure_policy: "stop"` (default) stops releasing new nodes after a failure; dependent nodes are marked `blocked`. `failure_policy: "continue"` allows independent branches to proceed, but descendants of a failed, cancelled or blocked dependency are still blocked. Workflow terminal status is `succeeded`, `failed`, `partial` or `cancelled` according to the node outcomes.

## Dependency handoff

Only completed dependencies are supplied to a downstream node. The dispatcher constructs a compact handoff containing the dependency node ID, run ID, final status, bounded summary, bounded structured result and artifact names. It is available as JSON in the task context and in `inputs.extra.kestreldock_workflow` (`workflow_id`, `node_id`, `dependencies`). The workflow event journal stores node IDs, run IDs and status/reason metadata, not the dependency result payload itself.

## Query, wait and control APIs

Web API:

- `POST /api/agent-workflows` validates and starts a workflow; returns HTTP 202 and a workflow record.
- `GET /api/agent-workflows` lists recent workflows; `GET /api/agent-workflows/:id` reads one.
- `GET /api/agent-workflows/:id/events?limit=100&after_id=0` reads the append-only event stream with a cursor.
- `POST /api/agent-workflows/:id/wait?timeout_seconds=25` waits for a bounded interval and returns current state.
- `POST /api/agent-workflows/:id/resume` explicitly continues a `partial` workflow.
- `POST /api/agent-workflows/:id/cancel` requests cancellation of active child tasks and blocks nodes that have not started.

MCP tools: `create_agent_workflow`, `get_agent_workflow`, `list_agent_workflows`, `get_agent_workflow_events`, `wait_for_agent_workflow`, `resume_agent_workflow` and `cancel_agent_workflow` expose the same operations.

## Correlation and audit trail

The workflow has a stable workflow ID and batch ID. Each child task receives trusted `workflowId` and `workflowNodeId` audit context plus a stable correlation ID derived from the workflow and node IDs. Child tasks remain ordinary Task records; workflow events link the parent workflow to each child run. Event types include workflow creation/queue/start, node dispatch intent/dispatched/recovered/completed/blocked, resume/cancel requests and final completion.

## Restart and replay safety

Workflow specifications, execution state and workflow events are stored in SQLite. On dispatcher startup, any `queued` or `running` workflow is marked `partial` with `workflow_interrupted_no_replay`; startup does not automatically replay a workflow.

An explicit resume reconciles child runs already recorded in the workflow state and can recover a locally created task whose `workflowId`/`workflowNodeId` audit context was committed before the child run ID was written back. If a dispatch intent exists but the outcome/run ID cannot be found, that node is failed with `workflow_dispatch_outcome_unknown_no_replay`. This deliberately fails closed rather than risking a duplicate remote side effect. Resume only releases nodes that remain pending and have no prior dispatch intent. Existing child run IDs are never blindly dispatched again.

Cancellation marks the workflow cancellation intent, asks the dispatcher to cancel active child run IDs, and prevents pending nodes from being released. Already completed child work is not rolled back.
