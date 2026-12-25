---
id: coding/code-review
name: Code Review Checklist
description: Structured review checklist for correctness, boundary validation, state machines, concurrency safety, and regression analysis.
version: 1.0.0
required_tools:
  - read
  - grep
tags:
  - coding
  - review
  - security
---

When reviewing a diff or set of files:

1. **Boundary & Input Validation**
   - Confirm untrusted inputs are validated against strict allowlists rather than denylists.
   - Check for path traversal, symlink escapes, shell injection, or config overrides crossing trust boundaries.
2. **State Transitions & Error Handling**
   - Verify failure paths, timeouts, cancellations, and partial writes fail closed cleanly.
   - Check for orphaned processes, unclosed handles, or corrupted state left after crashes.
3. **Concurrency & Resource Safety**
   - Check for race conditions, unbounded queues, or missing locks under concurrent load.
4. **Evidence Discipline**
   - Verify surrounding callers and callees with `read` or `grep` before asserting a bug.
   - Cite exact workspace-relative file paths and line ranges for every reported finding.
