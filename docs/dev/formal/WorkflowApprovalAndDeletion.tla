---- MODULE WorkflowApprovalAndDeletion ----
(*
 * P48.5 Formal Specification: Workflow Lifecycle, Approval/Redo, and Session Deletion Race.
 *
 * @source: dispatcher/core/workflow-coordinator.ts
 * @source: dispatcher/pro/workflow-platform-engine.ts
 * @source: dispatcher/core/session-deletion-service.ts
 * @source: dispatcher/core/chat-session-sync.ts
 *
 * Scope & Bounds:
 *   Models a 2-stage DAG (stage1 -> stage2) with human approval gate bound to a single
 *   cht_ or wfs_ session, plus concurrent operator session-deletion and cancel requests.
 *)
EXTENDS Naturals

VARIABLES
  sessionState,   \* "active" | "deleted"
  wfStatus,       \* "queued" | "running" | "awaiting_approval" | "succeeded" | "cancelled" | "failed"
  stage1Status,   \* "pending" | "running" | "succeeded" | "failed"
  stage2Status,   \* "pending" | "awaiting_approval" | "succeeded" | "rejected"
  gateApproved,   \* BOOLEAN
  delivered       \* BOOLEAN

vars == <<sessionState, wfStatus, stage1Status, stage2Status, gateApproved, delivered>>

TypeOK ==
  /\ sessionState \in {"active", "deleted"}
  /\ wfStatus \in {"queued", "running", "awaiting_approval", "succeeded", "cancelled", "failed"}
  /\ stage1Status \in {"pending", "running", "succeeded", "failed"}
  /\ stage2Status \in {"pending", "awaiting_approval", "succeeded", "rejected"}
  /\ gateApproved \in BOOLEAN
  /\ delivered \in BOOLEAN

Init ==
  /\ sessionState = "active"
  /\ wfStatus = "queued"
  /\ stage1Status = "pending"
  /\ stage2Status = "pending"
  /\ gateApproved = FALSE
  /\ delivered = FALSE

\* StartWorkflow: queued -> running (only while session is active)
StartWorkflow ==
  /\ sessionState = "active"
  /\ wfStatus = "queued"
  /\ wfStatus' = "running"
  /\ stage1Status' = "running"
  /\ UNCHANGED <<sessionState, stage2Status, gateApproved, delivered>>

\* Stage1Succeeds: opens approval stage2
Stage1Succeeds ==
  /\ sessionState = "active"
  /\ wfStatus = "running"
  /\ stage1Status = "running"
  /\ stage1Status' = "succeeded"
  /\ stage2Status' = "awaiting_approval"
  /\ wfStatus' = "awaiting_approval"
  /\ UNCHANGED <<sessionState, gateApproved, delivered>>

\* Stage1Fails: terminal workflow failure
Stage1Fails ==
  /\ sessionState = "active"
  /\ wfStatus = "running"
  /\ stage1Status = "running"
  /\ stage1Status' = "failed"
  /\ wfStatus' = "failed"
  /\ UNCHANGED <<sessionState, stage2Status, gateApproved, delivered>>

\* ApproveStage2: human operator approves; unlocks final delivery
ApproveStage2 ==
  /\ sessionState = "active"
  /\ wfStatus = "awaiting_approval"
  /\ stage2Status = "awaiting_approval"
  /\ gateApproved' = TRUE
  /\ stage2Status' = "succeeded"
  /\ wfStatus' = "succeeded"
  /\ delivered' = TRUE
  /\ UNCHANGED <<sessionState, stage1Status>>

\* RejectStage2: human operator rejects; terminal failure without delivery
RejectStage2 ==
  /\ sessionState = "active"
  /\ wfStatus = "awaiting_approval"
  /\ stage2Status = "awaiting_approval"
  /\ gateApproved' = FALSE
  /\ stage2Status' = "rejected"
  /\ wfStatus' = "failed"
  /\ UNCHANGED <<sessionState, stage1Status, delivered>>

\* RedoStage1FromApproval: redo_stages resets both stage1 and downstream stage2 atomically
RedoStage1FromApproval ==
  /\ sessionState = "active"
  /\ wfStatus = "awaiting_approval"
  /\ stage2Status = "awaiting_approval"
  /\ stage1Status' = "running"
  /\ stage2Status' = "pending"
  /\ wfStatus' = "running"
  /\ gateApproved' = FALSE
  /\ delivered' = FALSE
  /\ UNCHANGED <<sessionState>>

\* CancelWorkflow: operator cancels non-terminal run (required before session delete)
CancelWorkflow ==
  /\ sessionState = "active"
  /\ wfStatus \in {"queued", "running", "awaiting_approval"}
  /\ wfStatus' = "cancelled"
  /\ UNCHANGED <<sessionState, stage1Status, stage2Status, gateApproved, delivered>>

\* DeleteSession: guarded by session_has_blockers (only allowed when workflow is terminal)
DeleteSession ==
  /\ sessionState = "active"
  /\ wfStatus \in {"succeeded", "cancelled", "failed"}
  /\ sessionState' = "deleted"
  /\ UNCHANGED <<wfStatus, stage1Status, stage2Status, gateApproved, delivered>>

\* Terminal stutter action so TLC deadlock checking permits valid end states
Done ==
  /\ sessionState = "deleted"
  /\ UNCHANGED vars

Next ==
  \/ StartWorkflow
  \/ Stage1Succeeds
  \/ Stage1Fails
  \/ ApproveStage2
  \/ RejectStage2
  \/ RedoStage1FromApproval
  \/ CancelWorkflow
  \/ DeleteSession
  \/ Done

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

\* Invariant 1: Deleting a session must NEVER strand an active/non-terminal workflow run.
NoOrphanActiveWorkflowOnDeletedSession ==
  (sessionState = "deleted") => (wfStatus \in {"succeeded", "cancelled", "failed"})

\* Invariant 2: Final output is NEVER delivered unless the approval gate passed.
NoDeliveryWithoutGatePass ==
  delivered => (gateApproved /\ stage2Status = "succeeded" /\ wfStatus = "succeeded")

\* Invariant 3: Whenever stage1 is re-running (including after redo_stages), downstream stage2 cannot remain succeeded/awaiting_approval.
RedoResetsDownstream ==
  (stage1Status = "running") => (stage2Status = "pending" /\ ~delivered)

====
