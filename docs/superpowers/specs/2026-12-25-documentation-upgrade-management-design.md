# Documentation Cleanup and Upgrade Management Design

## Intent

Bring the operator-facing documentation back in line with the current KestrelDock release architecture and provide one authoritative guide for fleet upgrades. The primary readers are administrators installing, upgrading, verifying, and recovering Hub and compute nodes.

## Scope

- Add `docs/UPGRADE_MANAGEMENT.md` and `docs/UPGRADE_MANAGEMENT.zh-CN.md`.
- Delete `docs/NETWORK_OPERATIONS.md`, whose v0.4.11 fixed-node prototype instructions no longer describe the current DeploymentCore/KDK Agent deployment system.
- Update the documentation index, both root READMEs, both Getting Started guides, both CLI references, and related-guide links.
- Replace stale v0.7.1/v0.9.1 installation examples with the current package version, while avoiding new hardcoded version references where a dynamic Release URL or placeholder is clearer.
- Preserve Release Notes, Phase 0 baseline, Roadmap history, and `docs/superpowers/` design/plan records as historical material rather than presenting them as current operator instructions.

## Approaches

1. **Selected:** add a dedicated upgrade guide and remove the obsolete network-operations document. This separates current upgrade procedures from federation networking and eliminates misleading prototype instructions.
2. Rejected: retain and rewrite `NETWORK_OPERATIONS.md`. This would reduce link edits but continue mixing general network operations with release lifecycle management.

## Upgrade guide contents

- Release artifacts, ReleaseUpgradeManager, DeploymentCore, KDK Agent transport, managed `active-release.json`, and Watchdog responsibilities.
- Readiness preflight, version/commit inspection, dry-run, single-node canary, serial fleet rollout, and explicit `--force` recovery semantics.
- The distinction between node upgrades through `kdk fleet sync` and source-linked Hub upgrades through the Dashboard/maintainer workflow.
- Persistent Hub and node environment configuration for signed Hub-cache downloads, private listener requirements, and loopback compatibility when Cloudflare still targets `127.0.0.1`.
- Authenticated first install/offline bootstrap for old nodes without Hub-origin support, with checksum and host-key verification.
- Health, exact commit, managed runtime, previous-release, and final dry-run verification.
- Automatic rollback behavior, explicit known-good-version recovery, and troubleshooting for provider, managed-layout, checksum, private-origin, and public-listener failures.
- Links to configuration, federation, deployment artifact, and maintainer release documentation instead of duplicating those guides.

## Constraints

- Keep English and Simplified Chinese content aligned.
- Use placeholders rather than real node credentials, private IP addresses, or user-specific paths.
- Document only commands and behavior confirmed in the current CLI and deployment implementation.
- Do not change runtime code, release versions, Roadmap completion status, or historical Release Notes.

## Verification

- Check that no active documentation links to `NETWORK_OPERATIONS.md`.
- Validate relative Markdown links and new document entries.
- Compare CLI examples with `dispatcher/cli/index.ts` and installer/deployment guides.
- Run `git diff --check`, documentation-focused searches for stale versions/references, and the repository's existing checks relevant to documentation changes.
