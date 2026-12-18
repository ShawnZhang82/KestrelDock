# Artifact Deployment (stage 2: node-side installer)

KestrelDock builds one immutable runtime artifact on a trusted development/build node. The node-side installer verifies and stages the exact artifact bytes, creates an immutable release directory, atomically switches the `current` symlink, restarts the configured systemd service, and rolls back the symlink if health verification fails.

## Build and verify

    npm run build
    npm run deploy:build
    npm run deploy:verify -- artifacts/deploy/kestreldock-v0.4.0-linux-x64.tar.gz

Deployable artifacts require a clean Git worktree. `--allow-dirty` is for local testing only; the verifier rejects those artifacts.

## Node-side install

Run on the target Linux node after securely transferring both the archive and its sidecar manifest:

    node scripts/deploy/install-release.mjs \
      --artifact /var/tmp/kestreldock.tar.gz \
      --manifest /var/tmp/kestreldock.tar.gz.manifest.json \
      --root /opt/kestreldock \
      --service kestreldock.service \
      --health-url http://127.0.0.1:8787/health

The installer requires a Linux systemd service and a loopback HTTP health endpoint. The health endpoint should return a 2xx response and, when it includes a JSON `version` field, that value must match the new release version.

## Filesystem contract

- `<root>/releases/<version>-<commit>` contains immutable runtime files.
- `<root>/current` is an atomically replaced relative symlink to the active release.
- Node identity, secrets, environment files, databases, logs, model caches, and user configuration must live outside the release directory and are never copied or removed by the installer.
- The installer rejects a non-symlink `current`, unsafe archive paths, links/special files, dirty artifacts, target platform/architecture mismatches, and duplicate release names.
- The installer snapshots archive and manifest bytes before verification and extraction to avoid archive replacement between those steps.
- A failed restart or health check restores the previous symlink and attempts to restart the previous release. Failed release directories are retained for diagnosis.

## Safety limits

This stage does not perform SSH distribution, multi-node rollout, service-unit creation, configuration migration, database migration, or automatic release pruning. Do not run against production until the node's service layout and health endpoint have been confirmed and a disposable-node rollback drill has passed.

## Tests

    npm run deploy:test

## Node-side release installation

The installer verifies the artifact again on the target node, snapshots the exact archive bytes to prevent a verify/extract race, extracts into a new immutable release directory, and atomically switches the current symlink. It restarts the configured systemd service and requires the node's /health response to report ok=true plus the exact requested package version and 40-character Git commit. The builder embeds build-info.json in the release, and /health exposes its validated git_commit so same-semver builds cannot be mistaken for the newly deployed revision. Any restart or health failure restores the previous current symlink and attempts to restart the prior release.

The installer intentionally refuses to activate unless the systemd unit is already configured with WorkingDirectory set to <deployment-root>/current and ExecStart invoking <deployment-root>/current/dist/dispatcher/cli/index.js. It also requires noninteractive sudo access for the service restart. This guard is important: the current Nanjing and Shanghai service units still point to different legacy launch paths, so neither node is ready for artifact activation until its unit is migrated and reviewed.

Example (after the service unit migration is completed):

    npm run deploy:install -- --artifact /tmp/kestreldock.tar.gz --root /home/ubuntu/codeworks/KestrelDock --service kdk-nanjing.service --health-url http://100.67.30.12:8790/health

Use the target node's own Tailscale IPv4 address in the health URL. The installer only accepts loopback or the node's own Tailscale IPv4 address. Do not run this command against a live node until the unit migration, current symlink, sudo policy, and rollback have been verified on a disposable service instance.

## SSH distribution (stage 3)

After building and verifying an immutable artifact, the development node can distribute it over SSH and invoke the node-side installer:

    npm run deploy:push -- --artifact artifacts/deploy/kestreldock-v0.4.0-linux-x64.tar.gz --node shanghai-vps

Multiple nodes are deployed serially; the command stops at the first failed node. `--dry-run` prints the SSH/SCP operations without connecting. SSH public-key authentication and a pre-verified host key in `known_hosts` are required; password prompts are disabled. The command transfers only the archive, manifest, and installer/verifier scripts. It does not copy source code, `.env`, node identity, runtime state, logs, or model caches.

A custom target can be supplied explicitly:

    npm run deploy:push -- --artifact <archive> --target ubuntu@<tailscale-ip> --root /opt/kestreldock --service kdk.service --health-url http://<tailscale-ip>:8790/health

The known Shanghai and Nanjing target profiles use `/opt/kestreldock` as the intended versioned deployment root. They are not production-ready yet: their current systemd units still use legacy working directories/launch paths, and Nanjing's unit was observed inactive while its worker process remained present. The installer deliberately refuses activation until each unit is migrated to `<root>/current` and passes its preflight. This command must not be used to bypass that guard.

Before transferring bytes, `deploy:push` performs a remote preflight: the target systemd unit must be active, non-interactive sudo must be available, its `WorkingDirectory` must equal `<root>/current`, and its `ExecStart` must reference `<root>/current/dist/dispatcher/cli/index.js`. The node-side installer repeats these checks immediately before activation. This intentionally prevents the current legacy Shanghai/Nanjing service layouts from receiving or activating a release until their service migration has been completed.

## Systemd service migration

The service migration helper first creates a sanitized immutable copy of the existing workspace under `releases/legacy-<version>-<commit>` and atomically points `current` at it. It excludes `.git`, `.env*`, credential files/directories, caches, artifacts and logs, and refuses source symlinks. This legacy copy is the rollback baseline for the first artifact install. It then backs up the original unit and metadata, atomically writes the replacement unit, and runs only `systemctl daemon-reload`; it deliberately does **not** stop, start, or restart the service. The artifact installer performs the controlled restart after the new release is installed and `current` switches, then checks health and restores the legacy release symlink if needed.

Plan a migration (read-only):

    node scripts/deploy/service-migration.mjs --node shanghai-vps
    node scripts/deploy/service-migration.mjs --node nanjing-vps

Stage the unit only after reviewing the plan (must run as root). This also seeds the current legacy workspace as the first rollback release:

    sudo node scripts/deploy/service-migration.mjs --node shanghai-vps --mode apply --confirm "MIGRATE shanghai-vps"

Rollback the unit file (does not restart the service):

    sudo node scripts/deploy/service-migration.mjs --node shanghai-vps --mode rollback --backup-dir <backup-dir> --confirm "ROLLBACK shanghai-vps"

After staging, build a clean artifact from a committed tree and deploy it with `npm run deploy:push -- --artifact <archive> --node shanghai-vps`. The installer accepts an already-active service, or an inactive service only when the target port is free; an inactive service with a listener is blocked. Shanghai keeps its `/usr/local/bin/node`, node ID, port and workspace. Nanjing keeps `/usr/bin/node`, its PATH, `NODE_ENV=production`, restart policy and systemd hardening. Both resolve the Tailscale IPv4 address at service start and use `/opt/kestreldock/current` as `WorkingDirectory` and code root. Unknown systemd drop-ins are a hard blocker and are never overwritten.

**Current Nanjing blocker:** its `kdk-nanjing.service` is inactive while port 8790 has a listener process whose ownership has not yet been established. The migration plan reports this conflict; the helper will not terminate or adopt that process. Identify and safely drain it before attempting service activation. The helper does not modify either VPS unless an operator explicitly runs its `--mode apply` command there.


### Published platform names

Deploy archives use `linux-x64`, `linux-arm64`, `macos-x64`, and `macos-arm64` in their filenames. Node.js reports macOS as `darwin`; the manifest therefore keeps `builder.platform` and `target.platform` as `darwin` and records the public-facing `artifactPlatform` as `macos`. The installer verifies the supplied artifact and manifest by their bound filename and digest, so previously published `darwin-*` archives (including v0.4.5) remain installable; no runtime platform identifier is renamed.
