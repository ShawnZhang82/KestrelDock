# Development and Release Guide

[English](./development.md) | [简体中文](./development.zh-CN.md) · [← Documentation Map](../README.md)

This guide covers the local development workflow, quality checks, Git hooks, and maintainer-only delivery commands. It does not create or publish a release by itself.

## 1. Prerequisites and Source Setup

- Node.js >= 22.5.0.
- npm and Git.
- A local checkout of the KestrelDock repository.

Typical source setup:

    git clone https://github.com/ShawnZhang82/KestrelDock.git
    cd KestrelDock
    npm install

Build the TypeScript output before running the CLI from the repository:

    npm run build

The project exposes the kdk and kestreldock CLI aliases after local linking with npm link.

## 2. Day-to-Day Development Loop

A practical change loop is:

1. Read the relevant architecture and module documentation.
2. Create a focused branch or isolated worktree.
3. Make a small, scoped change.
4. Run typecheck and the targeted tests.
5. Run the full test suite when the change affects shared behavior.
6. Inspect git diff, git diff --check, and the final working-tree status.
7. Request independent review before merging.

Keep changes scoped. Avoid committing generated output, local runtime state, credentials, task artifacts, or unrelated user files.

## 3. Build and Type Checking

| Command | Purpose |
| --- | --- |
| npm run typecheck | Run TypeScript checks without emitting build output. |
| npm run build | Compile TypeScript into dist/. |
| npm run clean | Remove the generated dist/ directory. |

The CLI entry point used by the package is built under dist/dispatcher/cli. Rebuild after source changes before validating CLI behavior.

## 4. Test Workflows

| Command | Purpose / Requirement |
| --- | --- |
| npm test | Build and run the offline unit and integration test suite. |
| npm run test:security | Build and run the security-focused test selection. |
| npm run test:live | Build and run the live oMLX integration smoke test; requires a reachable local oMLX environment. |
| npm run test:runner | Run the test-runner harness tests. |
| npm run benchmark | Build and start the CLI benchmark workflow. |
| npm run deploy:test | Run tests for release artifact and deployment helper scripts. |

Use the narrowest relevant test while iterating, then run npm test before proposing a merge. Live tests depend on the local model/runtime environment and should not be treated as a required offline check.

## 5. Git Hooks

Install the repository pre-commit hook with:

    npm run hooks:install

This configures Git to use the repository .githooks directory and marks the pre-commit script executable. Review the hook behavior before relying on it in automated environments.

## 6. Ship Helper: Commit and Push

The ship helper is a maintainer convenience, not a documentation or test command:

    npm run ship -- "docs: update contributor guide"

It runs typecheck, npm test, npm pack --dry-run, then stages all changes with git add -A, creates a commit, and pushes the current branch. The --no-push option still creates the commit but skips the push.

**Important:** inspect git status --short before using this helper. Because it stages all changes, it can include unrelated untracked files or user-owned patches. Prefer manual staging when the working tree contains files that must remain untouched.

## 7. Release Helper: Version, Tag, and GitHub Release

Release is a separate maintainer-only operation:

    npm run release -- --dry-run patch
    npm run release -- patch

The dry-run performs checks and npm pack --dry-run without changing the version or pushing a tag. A real release:

1. Requires a clean working tree.
2. Runs typecheck and npm test.
3. Updates the package version using patch, minor, major, or an explicit version.
4. Creates the corresponding version commit and tag.
5. Pushes the branch and tags, triggering the GitHub Release workflow to package and publish the release artifact.

Do not run the real release command for an ordinary documentation or code change. It changes package version/tag state and initiates release publication.

## 8. Deployment Artifact Helpers

The package also provides scripts for building and checking deployment artifacts:

- npm run deploy:build
- npm run deploy:verify
- npm run deploy:install
- npm run deploy:test

These are deployment/maintainer workflows. Follow the deployment guide and verify backups, target node identity, artifact checksums, and rollback strategy before changing a running service.

## 9. Documentation Contribution Checklist

- Keep the English and Simplified Chinese guides aligned.
- Confirm every relative Markdown link and heading anchor.
- Prefer links to existing architecture and feature docs over duplicated long explanations.
- Check command examples against the current CLI implementation.
- Do not include real credentials, machine-specific private addresses, or user-specific filesystem paths.
- Run git diff --check and inspect the final changed-file list.

## Related Guides

- [Getting Started](../user/getting-started.md)
- [CLI Reference](../user/cli-reference.md)
- [Configuration](../user/configuration.md)
- [Multi-Node Federation](../user/multi-node-federation.md)
- [Upgrade and Release Management](../user/upgrade-management.md)
- [Architecture](./architecture.md)
