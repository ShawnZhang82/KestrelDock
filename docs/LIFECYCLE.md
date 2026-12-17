# KestrelDock Log & Artifact Lifecycle

This document describes the local lifecycle manager, authenticated fleet read APIs, policy overrides, and the read-only Storage Dashboard.

## Safety model

- Lifecycle management is local to the KestrelDock instance whose CLI is invoked.
- `kdk retention plan` and `kdk retention run --dry-run` only inspect and report.
- `kdk retention run --apply` is the only command that moves eligible files. It moves eligible files into `~/.kestreldock/quarantine/<job-id>/payload/` and writes a manifest.
- Quarantined files can be restored with `kdk retention restore <job-id>`. Restore never overwrites an existing destination.
- `kdk retention purge` only previews expired quarantine payloads. `kdk retention purge --apply` is the explicit, irreversible deletion command.
- The default recovery window is 7 days. Purge checks that the window has expired, the payload is a regular non-symlink file in the quarantine payload directory, and its size, modification time, and recorded SHA-256 still match the manifest.
- Purge state is persisted as `purge_pending` before unlink and `purged` after unlink so an interrupted purge can be retried safely. The job manifest and `lifecycle-audit.jsonl` are retained as records; they are not themselves purged.
- The manager refuses symlinks, path traversal, roots outside `user_data_dir`, duplicate managed roots, and files outside the configured `runs`, `outputs`, and `conversations` roots.

## Protected data

The manager does not automatically move:

- `request.json`, `result.json`, or task database records/events.
- Original files under `runs/<run-id>/artifacts/`.
- SQLite database, `-wal`, or `-shm` files.
- Project workspaces, Git worktrees, source files, or custom tools.
- Files belonging to queued, preparing, running, validating, or retry-wait tasks.
- Tasks awaiting approval.
- Tasks attached to active local projects.
- Pinned runs.
- Failed tasks within the configured failed-task recovery window.

The current quarantine candidates are limited to expired root-level `worker.log`/rotated worker logs and `events.jsonl` under task run directories, output mirrors whose names are associated with a known run ID, and conversation Markdown files associated with a known run ID.

## Local CLI

    kdk storage status
    kdk retention status
    kdk retention plan
    kdk retention run --dry-run
    kdk retention run --apply
    kdk retention restore <cleanup-job-id>
    kdk retention purge
    kdk retention purge --apply
    kdk retention pin <run-id>
    kdk retention unpin <run-id>

`--apply` is required for both quarantine moves and permanent purge. Omitting it always previews.

## Fleet CLI and remote policy

    kdk retention fleet status
    kdk retention fleet plan
    kdk retention fleet policy get <node-id>
    kdk retention fleet policy set <node-id> --worker-log-days 14 --events-days 45
    kdk retention fleet policy clear <node-id>

The Hub uses the existing authenticated Node Federation MCP channel to read remote `retention_status` and `retention_plan`. Remote nodes report their own local paths, capacity, quarantine state, and cleanup previews. Offline nodes and older nodes without lifecycle MCP tools are reported as unavailable rather than treated as empty.

Fleet policy overrides are written to `~/.kestreldock/lifecycle-policy.json` on the selected node. Only retention durations and `quarantine_days` are accepted. The policy cannot alter `enabled`, `dry_run`, protection switches, log size/rotation settings, or create a remote cleanup/purge action. Each node applies its override locally when constructing its LifecycleManager.

Neither fleet commands nor MCP lifecycle tools remotely start quarantine or purge. Remote purge remains a local action requiring explicit `kdk retention purge --apply` on that node.

## Storage Dashboard

The Web Dashboard has a Storage & Retention view with:

- Local `runs`, `outputs`, and `conversations` file counts and bytes.
- Local quarantine job count and recovery-window duration.
- Local cleanup candidate count and estimated bytes.
- Registered remote node online/offline state, available storage totals, and per-node filesystem pressure when the remote node supports the status field.
- Local filesystem capacity, available bytes, and warning/cleanup/emergency threshold classification (read-only; no automatic disk-pressure action).
- Per-node read-only retention plan summaries and a small sample of candidate paths.

Read-only REST endpoints:

    GET /api/storage/status
    GET /api/storage/plan
    GET /api/storage/fleet/status
    GET /api/storage/fleet/plan

The Dashboard exposes no quarantine, restore, or purge buttons/endpoints. Use the local CLI on the corresponding node for any mutation. The web UI only fetches and renders status/plan data.

## P7 read-only filesystem pressure telemetry

GET /api/storage/status now includes a filesystem object for the verified real path of user_data_dir. The capacity probe uses filesystem statistics (statfs) and reports total capacity, capacity consumed from the perspective of an unprivileged process, free blocks, available bytes, and the derived pressure level.

usedPercent is calculated as (totalBytes - availableBytes) / totalBytes, so filesystem-reserved blocks that are not available to KestrelDock count toward pressure. The configured thresholds are inclusive: warning (70%), cleanup (85%), and emergency (92%). If the capacity probe fails, filesystem is null and the status response carries a warning.

These levels are advisory only. Crossing 85% does not start quarantine, and crossing 92% does not delete or move anything. The Dashboard continues to expose only status and plans; operators must review a local retention plan and separately invoke an explicit CLI mutation when appropriate.

### Reproducible CoW benchmark

Run the disposable macOS benchmark with:

    npm run benchmark:cow

It creates random test files only inside an OS temporary directory and removes that directory in a finally block. The default is three rounds for each size. KDK_COW_BENCH_ROUNDS can set 1–20 rounds.

P7 validation on the macOS mac-m5 node (2026-12-17, three rounds, median wall-clock time):

| File size | Normal copy | cp -c clone | Relative speed |
|---:|---:|---:|---:|
| 64 KiB | 0.155 ms | 1.284 ms | 0.12x |
| 1 MiB | 0.572 ms | 1.086 ms | 0.53x |
| 2 MiB | 1.366 ms | 1.403 ms | 0.97x |
| 4 MiB | 1.916 ms | 1.302 ms | 1.47x |
| 8 MiB | 3.864 ms | 1.681 ms | 2.30x |
| 16 MiB | 7.846 ms | 1.698 ms | 4.62x |
| 64 MiB | 33.388 ms | 1.587 ms | 21.04x |

All seven clone sizes had distinct inodes and passed the source-hash write-isolation check. The filesystem-reported blocks values were the same for source, normal copy, and clone in this run; these values are not a direct measurement of APFS container-level physical space saved. The measured crossover is between 2 MiB and 4 MiB on this node. The production macOS writer therefore bypasses the cp -c subprocess for files smaller than 4 MiB and uses CoW for files at or above 4 MiB. This cutoff is a conservative local benchmark result, not a universal APFS constant.

## P8.1 daily storage snapshots and growth trends

The Storage & Retention Dashboard now supports local daily storage snapshots and read-only growth reporting.

- Snapshot records are appended to `user_data_dir/storage-snapshots.jsonl` (one versioned JSON record per line). The file records the local node ID, host-local calendar date, capture timestamp, managed root file/byte totals (`runs`, `outputs`, and `conversations`), and filesystem capacity metrics from `LifecycleManager.status()`.
- Snapshot creation is explicit: use the Dashboard's **Capture today's snapshot** action, which calls `POST /api/storage/snapshot`. There is no automatic snapshot on page load. Repeated or concurrent captures for the same local date and node reuse the existing record; they do not overwrite it.
- `GET /api/storage/growth?days=7` and `?days=30` are read-only. The `days` parameter accepts integers from 1 through 365 and defaults to 30. An empty history returns `status: empty`; the API does not synthesize historical points.
- Managed-storage growth is calculated from the sum of the three managed roots between adjacent real snapshots. `deltaBytes` is the net byte change and `growthPercent` is relative to the previous snapshot's managed total. Missing calendar dates are not interpolated. Fewer than two snapshots are shown as insufficient data in the Dashboard.
- Filesystem total/used/free/available bytes and used percentage are captured independently. If the filesystem probe fails, those fields remain `null`; managed-root growth can still be reported.
- Snapshot history is append-only in P8.1. There is no retention pruning, automatic cleanup, file movement, or disk-pressure action for this JSONL history. Operators can inspect it locally; lifecycle cleanup behavior remains unchanged.

## Defaults

- Worker log max size: 5 MiB.
- Worker log history: 3 rotated files (`worker.log.1` through `.3`).
- Worker log age: 7 days.
- `events.jsonl` age: 30 days.
- Output mirror age: 30 days.
- Conversation age: 90 days.
- Recent failed task protection: 14 days.
- Quarantine recovery window: 7 days.
- `dry_run: true`.

The worker log size and rotation count are read by the Dispatcher and applied to all built-in Worker log writers.

## Deliberate next-phase limits

The following fields are reserved for later work and are not active automated behavior:

- Scheduled scans using `scan_interval_hours`.
- Automatic/scheduled purge after `quarantine_days` (manual `retention purge --apply` is available).
- Task-record retention and SQLite event pruning.
- Original artifact lifecycle and deduplication between `runs/artifacts` and `outputs`.
- JSONL gzip compression.
- Automatic disk-pressure actions using the warning/cleanup/emergency percentages (read-only capacity telemetry and threshold classification are implemented; no automatic action is taken).
- Hub-coordinated remote quarantine or purge execution.

No SQLite rows, WAL/SHM files, original artifacts, or project files are purged. Manual purge permanently removes only verified payload files whose recovery window has elapsed; manifests and audit records remain.
