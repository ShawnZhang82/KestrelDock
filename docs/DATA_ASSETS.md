# Unified Run Data Asset Index

## Scope

The first version builds a read-only asset catalog from existing KestrelDock storage. It links the SQLite task row and event records to known files under each Run directory, registered Artifacts, date-bucketed Outputs mirrors, worker log rotations, and Conversation exports.

The index is derived on demand. It does not introduce a new database, move files, rewrite paths, change artifact writes, delete duplicates, or alter existing read APIs. Existing file locations and the StateStore remain authoritative.

## Asset relationships

- SQLite logical records: task metadata, request/result payloads, audit, metrics, and event count.
- Run files: request/result JSON, events.jsonl, worker.log and rotated log files.
- Artifacts: only entries registered by the task's artifacts_json metadata.
- Outputs mirrors: each mirror is linked to its source Artifact by a stable relatedAssetId. New mirror creation now attempts a copy-on-write clone where the filesystem supports it (macOS uses clonefile through cp -c; other platforms use Node's FICLONE mode); all unsupported/error cases fall back to a normal copy. The mirror remains a separate regular file at the same path, with independent write behavior.
- Conversations: the date-bucketed Markdown record for the Run.

Asset IDs are deterministic from the Run ID, asset kind, and storage locator. Files are not content-addressed in this version; SHA-256 metadata is used for verification only.

## Interfaces

CLI:
- kdk assets list [--run-id RUN_ID] [--kind artifact] [--limit 250] [--offset 0]
- kdk assets show RUN_ID::artifact::artifacts%2Freport.txt
- kdk assets verify [--run-id RUN_ID] [--kind artifact] [--limit 250] [--offset 0]
- kdk assets duplicates [--run-id RUN_ID] [--limit 100]

MCP tools: assets_list, assets_verify, and assets_duplicates (all read-only). Duplicate audits distinguish declared Artifact→Outputs mirrors from independent cross-Run duplicates.

HTTP API:
- GET /api/assets?runId=...&kind=...&limit=...&offset=...
- GET /api/assets/verify?runId=...&kind=...&limit=...&offset=...
- GET /api/assets/duplicates?runId=...&limit=...

Storage Dashboard displays total indexed assets, file bytes, output mirror bytes, and missing/blocked references.

## Integrity boundaries

The registry uses the configured storage roots and known Run IDs. Artifact paths must remain under the Run's artifacts/ directory. Symbolic links, non-regular files, and paths whose resolved target escapes a configured root are marked blocked and are never followed. Hash verification opens files read-only with no-follow semantics where supported.

## Next phase

Use read-only duplicate analysis to compare Artifact and Output mirror hashes, quantify repeated content across Runs, and identify safe future content-addressed storage opportunities. Do not replace originals with hardlinks or delete copies until compatibility, restore, and backup semantics are separately specified and approved.


## Duplicate audit semantics

The duplicate audit considers only task-registered Artifact originals and their Outputs mirrors. It first groups by file size (because identical content cannot have different byte lengths), and hashes only size buckets containing at least two files. File hashing uses read-only descriptors with no-follow semantics where supported and checks inode, size and timestamps before/after reading.

- grossDuplicateBytes is the theoretical bytes saved if all identical physical copies were collapsed to one copy.
- declaredMirrorBytesInDuplicateGroups counts Output mirror bytes whose registered source Artifact is present with the same hash. These are expected compatibility mirrors, not cleanup recommendations.
- independentDuplicateBytes estimates repeated physical copies after excluding each matching declared source-to-mirror relationship. crossRunDuplicateBytes and sameRunDuplicateBytes split this into cross-Run and within-Run Artifact repeats. These are estimates for storage design, not authorization to delete files.
- Hard links are grouped by device/inode identity and are not counted as multiple physical copies.
- Missing, blocked, unreadable, and metadata-mismatched candidates are reported separately.

The audit runs on demand only. Opening the Storage Dashboard does not automatically hash files.


## Local duplicate-audit baseline (2026-12-17)

Read-only audit of the current local StateStore found:

- 578 Run records and 1,190 registered filesystem candidates: 595 Artifact originals and 595 Outputs mirrors.
- All 1,190 files were SHA-256 hashed; 62,767,528 bytes were read.
- 564 duplicate-content groups were found: 547 declared-mirror-only groups and 17 groups with independent cross-Run Artifact duplication.
- Gross theoretical duplicate bytes: 31,386,182 B.
- Declared Output mirror bytes inside those groups: 31,383,764 B.
- Independent and cross-Run duplicate bytes: 2,418 B.
- Same-Run duplicate bytes: 0 B.
- Missing files, blocked paths, hash errors, and Artifact metadata hash mismatches: all 0.

The figures are a point-in-time baseline. New KestrelDock tasks will change the totals. The main source of duplicate storage is the intentionally materialized Outputs mirror, not repeated Artifact payloads across Runs. A general Content-Addressed Storage migration is therefore deferred; its independent cross-Run savings are currently negligible.

## Output mirror copy-on-write decision

New Output mirrors keep their existing date-bucketed paths and remain separate regular files. On macOS, the writer attempts the native copy-on-write clone operation through /bin/cp -c (clonefile). On other platforms it requests Node's COPYFILE_FICLONE mode. Both mechanisms retain a normal-copy fallback when cloning is unavailable. A clone has independent file metadata and diverges on write, preserving the old source-versus-export edit isolation.

This optimization applies only to newly exported mirrors. Existing Output mirrors are not rewritten or migrated. Hard links and symbolic links are deliberately not used because they would change edit isolation or path-safety assumptions.
