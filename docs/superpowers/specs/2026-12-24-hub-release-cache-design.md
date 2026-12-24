# Hub Release Cache and Private-Network Upgrade Design

**Date:** 2026-12-24
**Status:** Proposed, builder-check corrected
**Scope:** Hub verified release-cache distribution, signed node authorization, private-network download, and Nanjing/Shanghai migration

## Intent

Allow nodes that cannot reach GitHub to upgrade through the Hub-managed private network. Hub downloads and verifies each Release once, then serves only cached artifacts through short-lived, node-bound signed URLs. Initial installation and the first migration of old nodes remain an explicit bootstrap step; subsequent upgrades use the same Hub cache path.

## Goals

- Reuse the existing `~/.kestreldock/release-cache/<tag>/<artifact>` produced by `verifyAndCacheReleaseTarball()`.
- Add a Hub endpoint that streams only an existing cached artifact after validating node, Release, filename, SHA-256, expiry, and signed origin.
- Sign grants with the Hub Gateway credential. Nodes do not need the Hub credential and do not verify the HMAC themselves.
- Require each node to allow the Hub origin explicitly through configuration established during installation/bootstrap.
- Permit plain HTTP only for loopback or Tailscale CGNAT (`100.64.0.0/10`) endpoints. HTTPS remains supported. Redirects are rejected for Hub cache downloads.
- Preserve existing GitHub download behavior when no Hub download base URL is configured.
- Preserve artifact SHA-256, manifest commit, stage/activate/health, fail-stop, and rollback checks.
- Give existing old-version nodes one explicit out-of-band bootstrap, then verify future Hub-managed upgrades without GitHub access.
- Keep one-click installation and pairing-code enrollment as a separate follow-up workflow.

## Non-goals and anti-goals

- No generic HTTP proxy, arbitrary filesystem download, unsigned cache endpoint, or permanent download URL.
- No assumption that the Hub's registered node Bearer token equals the node's local master token or is available in raw form on the node.
- No node registration/pairing-code redesign in this increment.
- No automatic migration before exact host identity and bootstrap path are confirmed, and no disabling host-key verification.
- No unrestricted `0.0.0.0` listener shortcut or paid/subscription model calls.

## Approaches considered

1. **Generic mirror URL or mirror-host allowlist.** Introduces external mirror trust without reusing Hub verification. Rejected.
2. **Node-credential HMAC verified on both Hub and node.** Initially preferred, but builder review showed that a registered/issued Bearer token is not necessarily available as the same raw secret on the node. A signed full URL also creates an impossible self-reference when the token is in that URL. Rejected.
3. **Hub-signed URL plus explicit node-side Hub-origin allowlist.** Hub owns grant verification and cache access; nodes need only an explicit trusted Hub origin and continue SHA-256 verification. Selected after builder review.
4. **Unauthenticated internal HTTP file server.** Lacks expiry and node binding. Rejected.

## Grant contract

Add a versioned `ReleaseDownloadGrantV1` with:

```text
version=1
node_id=<registered target node>
release_id=<safe vX.Y.Z tag>
artifact_name=<single cached filename>
sha256=<64-char lowercase digest>
download_origin=<scheme + host + optional port, no path/query>
exp=<Unix seconds>
```

The grant is HMAC-SHA256 signed with the Hub Gateway credential. The endpoint path is derived canonically as `/dl/release/<grant>`; the signed claim contains the origin, not the token-bearing URL. This avoids self-reference while binding the endpoint's exact origin and path.

- Default TTL is ten minutes, maximum thirty minutes.
- Unknown node, malformed identifier, wrong signature/origin/path, expiry, or claim mismatch is rejected.
- Tokens and credentials are never logged or included in route diagnostics.
- `artifact_ref` in the existing `stage_release` operation is the complete signed URL. No additional operation field is required, so idempotency and transport envelopes retain their existing shape.

## Hub cache endpoint

Add `GET /dl/release/<grant>` to the Hub Gateway:

1. Verify the grant with the Hub Gateway credential and require `node_id` to reference an enabled registered KDK Agent node.
2. Require the request's actual origin to equal `download_origin` and the canonical path to equal `/dl/release/<grant>`.
3. Validate Release tag and single filename with the existing cache-key rules.
4. Resolve only `<userDataDir>/release-cache/<release_id>/<artifact_name>` and reject path escapes and symlinks.
5. Require the cached file's SHA-256 to equal the grant digest.
6. Stream with the existing verified pipeline, bounded artifact headers, `private, no-store`, and no token in logs.
7. Return generic 404/403 errors without revealing cache paths, credentials, or node URLs.

The endpoint authorizes Release download only. It grants no task, deployment, node-management, or enrollment permission.

## Node download behavior

`AgentDeploymentHandler` retains its existing GitHub allowlist and redirect behavior by default.

Add optional `KDK_RELEASE_DOWNLOAD_HOSTS`, a comma-separated list of explicit Hub hostnames/IPs. When a URL uses one of those hosts:

- HTTPS is accepted normally.
- HTTP is accepted only for `127.0.0.1`, `::1`, or Tailscale CGNAT addresses.
- Use `redirect: manual`; any redirect fails with `artifact_redirect_disallowed`.
- Apply the existing bounded timeout and then verify SHA-256 before extraction.
- Continue through the same entrypoint/dependency checks and DeploymentCore lifecycle.

A configured host enables a network origin, not proof of Release identity. The signed URL, node binding, expiry, Hub cache verification, and final SHA-256 together provide the Release evidence.

## Hub URL selection and grant timing

Add optional `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` on the Hub. It is the base URL reachable by nodes over the private network, for example `http://100.x.y.z:8790` using the operator-confirmed Tailscale address.

- When absent, the Release manager uses the existing GitHub `download_url`.
- When present, the Release manager builds a fresh node-specific signed URL only after the artifact has been cached and verified.
- Grant mode executes each node separately and mints its grant immediately before that node's rollout. Do not mint grants for a whole future batch and do not group different nodes by a shared grant URL.
- Existing grouping/canary/batch behavior remains unchanged when grant mode is disabled. Grant mode preserves channel order and fail-stop while using one-node execution groups.
- The Hub listener must explicitly bind to the approved private interface before using an HTTP CGNAT base URL. The base URL must match that listener.
- Invalid/nonprivate base URLs or missing node credentials fail preparation for the affected node without silently selecting another transport.

## Existing-node bootstrap

Nanjing and Shanghai currently run an older handler without the Hub-origin/private-HTTP capability. Their first migration is an explicit operator-approved out-of-band step:

1. Build and verify the new universal artifact.
2. Transfer the artifact, checksum, and installer through an authenticated channel with normal host-key verification.
3. Run the one-click installer from the local directory using the existing managed layout and service helper, with `KDK_RELEASE_DOWNLOAD_HOSTS` configured for the Hub.
4. Verify node ID, active Release, exact commit, `/health`, `/federation/info`, and Hub probe.
5. Keep the previous Release for rollback.

If authenticated transfer or host identity cannot be confirmed, leave the node on its current version and record the blocker. Do not use KDK task shell execution to bypass the deployment boundary.

## Tests

Deterministic coverage:

- Grant sign/verify, wrong node/Release/file/hash/origin/path, expiry, tampering, unknown/disabled node, and secret redaction.
- Hub endpoint streams only a cached matching artifact and rejects traversal, symlinks, missing cache, redirects, and expired replay.
- Node handler accepts configured loopback HTTP and rejects unconfigured or non-CGNAT HTTP, any redirect, and SHA mismatch.
- Existing GitHub behavior remains unchanged when Hub mode is disabled.
- Release manager creates fresh per-node grants just in time and never shares one node's grant with another.
- Full typecheck/build/runner/deploy/security/default suites and `git diff --check`.

Isolated acceptance:

- Start a temporary Hub on loopback and a temporary managed node.
- Download a harmless fake universal artifact through a signed loopback URL; prove wrong-node and expired grants fail.
- Run a real stage/activate/health cycle and verify exact commit.

## Live Nanjing/Shanghai acceptance

After deterministic and isolated acceptance, and using the operator-approved bootstrap:

1. Confirm the Hub Tailscale listener and matching base URL without exposing an unrestricted public listener.
2. Bootstrap each old node through the authenticated out-of-band path.
3. Run Hub dry-run, then upgrade each node separately through a freshly minted Hub cache URL.
4. Verify the target active Release, full commit, managed runtime, healthy probe, and previous-release rollback availability.
5. Confirm GitHub access is not required on the node during the upgrade. Preserve existing nodes if any check fails.

## Builder decisions

The builder may choose small internal helper names and response details consistent with current code. The builder may not weaken origin/signature checks, log grants, use a generic proxy, add pairing enrollment, mint grants for future batches, or perform live host changes without following the approved bootstrap and verification sequence.
