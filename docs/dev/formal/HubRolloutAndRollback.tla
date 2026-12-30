---- MODULE HubRolloutAndRollback ----
(*
 * P48.5 Formal Specification: Hub-Managed Fleet Rollout (Nodes-First) and Watchdog Rollback.
 *
 * @source: dispatcher/core/deployment-core.ts
 * @source: dispatcher/core/deployment-rollout.ts
 * @source: dispatcher/core/dispatcher/fleet-deployment-service.ts
 * @source: dispatcher/core/hub-self-update-verifier.ts
 *
 * Scope & Bounds:
 *   Models a Hub and 2 target compute nodes executing a `scope: all` rollout from v1 to v2,
 *   including node failure, Hub self-update crash, and Watchdog rollback to lastKnownGood.
 *)
EXTENDS Naturals

CONSTANTS Nodes \* e.g., {1, 2}

VARIABLES
  nodeVersion,      \* [Nodes -> {"v1", "v2"}]
  nodeHealth,       \* [Nodes -> {"healthy", "upgrading", "failed"}]
  hubVersion,       \* "v1" | "v2"
  hubLastKnownGood, \* "v1" | "v2"
  hubPhase          \* "idle" | "rolling_nodes" | "upgrading_hub" | "verifying_hub" | "rolled_back" | "completed" | "aborted"

vars == <<nodeVersion, nodeHealth, hubVersion, hubLastKnownGood, hubPhase>>

AllNodesAtV2Healthy ==
  \A n \in Nodes : nodeVersion[n] = "v2" /\ nodeHealth[n] = "healthy"

AnyNodeFailed ==
  \E n \in Nodes : nodeHealth[n] = "failed"

TypeOK ==
  /\ nodeVersion \in [Nodes -> {"v1", "v2"}]
  /\ nodeHealth \in [Nodes -> {"healthy", "upgrading", "failed"}]
  /\ hubVersion \in {"v1", "v2"}
  /\ hubLastKnownGood \in {"v1", "v2"}
  /\ hubPhase \in {"idle", "rolling_nodes", "upgrading_hub", "verifying_hub", "rolled_back", "completed", "aborted"}

Init ==
  /\ nodeVersion = [n \in Nodes |-> "v1"]
  /\ nodeHealth = [n \in Nodes |-> "healthy"]
  /\ hubVersion = "v1"
  /\ hubLastKnownGood = "v1"
  /\ hubPhase = "idle"

StartRollout ==
  /\ hubPhase = "idle"
  /\ hubPhase' = "rolling_nodes"
  /\ UNCHANGED <<nodeVersion, nodeHealth, hubVersion, hubLastKnownGood>>

BeginNodeUpgrade(n) ==
  /\ hubPhase = "rolling_nodes"
  /\ ~AnyNodeFailed
  /\ nodeVersion[n] = "v1"
  /\ nodeHealth[n] = "healthy"
  /\ nodeHealth' = [nodeHealth EXCEPT ![n] = "upgrading"]
  /\ UNCHANGED <<nodeVersion, hubVersion, hubLastKnownGood, hubPhase>>

NodeUpgradeSucceeds(n) ==
  /\ hubPhase = "rolling_nodes"
  /\ nodeHealth[n] = "upgrading"
  /\ nodeVersion' = [nodeVersion EXCEPT ![n] = "v2"]
  /\ nodeHealth' = [nodeHealth EXCEPT ![n] = "healthy"]
  /\ UNCHANGED <<hubVersion, hubLastKnownGood, hubPhase>>

NodeUpgradeFails(n) ==
  /\ hubPhase = "rolling_nodes"
  /\ nodeHealth[n] = "upgrading"
  /\ nodeHealth' = [nodeHealth EXCEPT ![n] = "failed"]
  /\ hubPhase' = "aborted"
  /\ UNCHANGED <<nodeVersion, hubVersion, hubLastKnownGood>>

\* Hub begins self-upgrade ONLY after every target node reached v2 + healthy
BeginHubUpgrade ==
  /\ hubPhase = "rolling_nodes"
  /\ AllNodesAtV2Healthy
  /\ hubPhase' = "upgrading_hub"
  /\ hubVersion' = "v2"
  /\ UNCHANGED <<nodeVersion, nodeHealth, hubLastKnownGood>>

HubSelfVerifySucceeds ==
  /\ hubPhase = "upgrading_hub"
  /\ hubVersion = "v2"
  /\ hubLastKnownGood' = "v2"
  /\ hubPhase' = "completed"
  /\ UNCHANGED <<nodeVersion, nodeHealth, hubVersion>>

\* Watchdog detects crash/failed self-verify and atomically reverts active pointer to lastKnownGood
HubWatchdogRollback ==
  /\ hubPhase = "upgrading_hub"
  /\ hubVersion' = hubLastKnownGood
  /\ hubPhase' = "rolled_back"
  /\ UNCHANGED <<nodeVersion, nodeHealth, hubLastKnownGood>>

Done ==
  /\ hubPhase \in {"completed", "aborted", "rolled_back"}
  /\ UNCHANGED vars

Next ==
  \/ StartRollout
  \/ \E n \in Nodes : BeginNodeUpgrade(n)
  \/ \E n \in Nodes : NodeUpgradeSucceeds(n)
  \/ \E n \in Nodes : NodeUpgradeFails(n)
  \/ BeginHubUpgrade
  \/ HubSelfVerifySucceeds
  \/ HubWatchdogRollback
  \/ Done

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

\* Invariant 1: Hub NEVER upgrades to v2 before all target nodes are healthy on v2.
HubNeverUpgradesBeforeNodesReady ==
  (hubVersion = "v2") => AllNodesAtV2Healthy

\* Invariant 2: If any node failed rollout, Hub stays pinned at v1 (never enters version mismatch).
NoSplitBrainHubAheadOfFailedNode ==
  AnyNodeFailed => (hubVersion = "v1")

\* Invariant 3: After Watchdog rollback, Hub active version converges to hubLastKnownGood.
RollbackConvergesToLastKnownGood ==
  (hubPhase = "rolled_back") => (hubVersion = hubLastKnownGood)

====
