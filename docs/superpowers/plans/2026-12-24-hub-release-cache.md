# Hub Release Cache and Private-Network Upgrade Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Distribute verified Release artifacts through short-lived Hub-signed, node-bound URLs over an explicitly configured private network.

**Architecture:** Add a small HMAC grant module and a cache-only Gateway route. Reuse the existing Release cache and DeploymentCore lifecycle; nodes explicitly allow the Hub host and retain SHA-256 verification. Grant mode executes each node separately with a just-in-time URL.

**Tech Stack:** TypeScript, Node.js HTTP/crypto/test runner, existing KDK DeploymentCore

**Spec:** `docs/superpowers/specs/2026-12-24-hub-release-cache-design.md`

## Global Constraints

- No generic proxy, unsigned cache route, permanent grant, unrestricted listener, or host-key bypass.
- Sign with the Hub Gateway credential; never assume a node shares its local master token with Hub.
- Keep `stage_release.artifact_ref` as the complete signed URL; do not add operation fields.
- Sign origin, not the token-bearing URL. Canonical path is `/dl/release/<grant>`.
- Default TTL ten minutes, maximum thirty minutes; mint immediately before each node's rollout.
- Existing GitHub behavior remains unchanged when `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL` is absent.
- Plain HTTP is limited to loopback or Tailscale CGNAT; signed cache downloads reject redirects.
- No pairing enrollment, paid model calls, or automatic old-node migration without verified host identity.

## Review Focus

- Tampered node/Release/origin/path and expired grants must fail before filesystem access.
- One node's grant must never authenticate another node or be shared by rollout grouping.
- A symlink or wrong cached digest must fail closed without revealing the cache path.
- Existing unsigned GitHub upgrades must retain current allowlist and redirect behavior.
- Existing old nodes must remain unchanged until the approved out-of-band bootstrap succeeds.

---

### Task 1: Signed Grant and Hub Cache Endpoint

**Files:**
- Create: `dispatcher/core/release-download-grant.ts`
- Modify: `dispatcher/core/remote-server.ts`
- Test: `tests/unit/release-download-grant.test.ts`, `tests/integration/hub-release-cache.test.ts`

**Interfaces:**
- Produces `createReleaseDownloadGrant({ nodeId, releaseId, artifactName, sha256, downloadOrigin }, hubCredential, options?)` and `verifyReleaseDownloadGrant(token, hubCredential, options?)`.
- Claims: `version`, `node_id`, `release_id`, `artifact_name`, `sha256`, `download_origin`, `exp`.
- Produces `releaseDownloadPath(token) = /dl/release/<token>` and bounded cache-stream validation.

- [ ] **Step 1: Write failing tests** for sign/verify, wrong claims, expiry, tampering, malformed values, canonical path, and real Gateway streaming of a cached fake artifact. Include wrong-node, missing cache, wrong digest, symlink, and secret-redaction cases.
- [ ] **Step 2: Run RED** with `npm run build && node --test dist/tests/unit/release-download-grant.test.js dist/tests/integration/hub-release-cache.test.js`.
- [ ] **Step 3: Implement** the grant module and `GET /dl/release/<grant>` before the existing generic `/dl/` route. Resolve only `release-cache/<release>/<name>`, reject path escape/symlink, verify cached SHA-256, and stream through the existing verified pipeline without logging grants.
- [ ] **Step 4: Run GREEN** using the same command.
- [ ] **Step 5: Commit** `feat: add signed Hub release cache downloads`, including the spec and plan.

### Task 2: Explicit Hub Origin on Nodes

**Files:**
- Modify: `dispatcher/core/agent-deployment-handler.ts`, `dispatcher/core/remote-server.ts`
- Test: `tests/unit/remote-deployment-ops.test.ts`, `tests/integration/hub-release-cache.test.ts`

**Interfaces:**
- Parses optional comma-separated `KDK_RELEASE_DOWNLOAD_HOSTS` and merges it with the existing GitHub allowlist.
- Produces bounded helpers to recognize allowed Hub hosts and permit HTTP only for loopback or Tailscale CGNAT.

- [ ] **Step 1: Write failing tests** proving configured loopback HTTP succeeds, unconfigured hosts and non-CGNAT HTTP fail, configured HTTPS remains valid, redirects fail, wrong SHA fails, and existing GitHub behavior is unchanged.
- [ ] **Step 2: Run RED** with `npm run build && node --test dist/tests/unit/remote-deployment-ops.test.js dist/tests/integration/hub-release-cache.test.js`.
- [ ] **Step 3: Implement** host parsing/merging in the Gateway-to-Agent handler wiring and redirect/manual/private-HTTP validation in `AgentDeploymentHandler`.
- [ ] **Step 4: Run GREEN** using the same command.
- [ ] **Step 5: Commit** `feat: allow explicit Hub download origins on nodes`.

### Task 3: Just-in-Time Hub URLs in Release Management

**Files:**
- Modify: `dispatcher/core/release-updater.ts`, `dispatcher/core/dispatcher.ts`
- Test: `tests/unit/release-upgrade-deployment-core.test.ts`, `tests/integration/hub-release-cache.test.ts`

**Interfaces:**
- Adds optional ReleaseUpgradeManager dependency `createHubDownloadUrl({ nodeId, releaseId, artifactName, sha256 }): string`.
- Dispatcher implements grant creation using `KESTRELDOCK_RELEASE_DOWNLOAD_BASE_URL`, the Hub Gateway credential, and the target node ID.

- [ ] **Step 1: Write failing tests** proving disabled mode uses GitHub, grant mode uses per-node signed URLs, grants are created immediately before each one-node rollout, URLs never cross nodes, invalid/nonprivate base URLs fail preparation, and channel/fail-stop behavior remains intact.
- [ ] **Step 2: Run RED** with `npm run build && node --test dist/tests/unit/release-upgrade-deployment-core.test.js dist/tests/integration/hub-release-cache.test.js`.
- [ ] **Step 3: Implement** the optional dependency and per-node grant branch without changing existing non-grant grouping. Reuse the verified cached artifact and create grants only after verification.
- [ ] **Step 4: Run GREEN** using the same command.
- [ ] **Step 5: Commit** `feat: distribute node-bound Hub release URLs`.

### Task 4: Documentation, Security Gate, and Acceptance

**Files:**
- Modify: `scripts/run-tests.mjs`, `scripts/run-tests.test.mjs`, `docs/CONFIGURATION.md`, `docs/CONFIGURATION.zh-CN.md`, `docs/MULTI_NODE_FEDERATION.md`, `docs/MULTI_NODE_FEDERATION.zh-CN.md`, `docs/KDK_DEVELOPMENT_ROADMAP.md`
- Test: all project tests

- [ ] **Step 1: Add failing allowlist membership assertions** for `unit/release-download-grant.test.js` and `integration/hub-release-cache.test.js`; run `node --test scripts/run-tests.test.mjs` and confirm RED.
- [ ] **Step 2: Register both suites** and document the two environment variables, grant TTL/security, listener requirements, GitHub fallback, and first-bootstrap rule.
- [ ] **Step 3: Run** typecheck, build, test-runner, deploy tests, security tests, full `npm test`, and `git diff --check`.
- [ ] **Step 4: Run isolated loopback acceptance** with a temporary Hub and managed node, including wrong-node/expired grants and exact-commit health. Save redacted evidence under `outputs/`.
- [ ] **Step 5: Bootstrap and upgrade Nanjing/Shanghai** only after authenticated host identity and file transfer are available. Confirm Hub Tailscale listener/base URL, run separate Hub dry-run/apply, verify target Release/commit/health and rollback availability. If the authenticated channel is unavailable, record the blocker and leave the nodes unchanged.
- [ ] **Step 6: Commit** `test: verify private Hub release upgrades`; do not release or push without explicit operator instruction.
