---
name: code-review
description: Structured code review checklist for correctness, security, state machines, and regression analysis.
---

# Code Review Checklist

When reviewing a diff or set of files:

1. **Boundary & Input Validation**
   - Are untrusted inputs validated against strict allowlists rather than denylists?
   - Can path traversal, shell injection, or config override bypass trust boundaries?
2. **State Transitions & Error Handling**
   - Are failure paths, timeouts, cancellations, and partial writes handled cleanly?
   - Can orphaned processes, unclosed handles, or corrupted state remain after crashes?
3. **Concurrency & Resource Safety**
   - Are race conditions, unbounded queues, or missing locks possible under concurrent load?
4. **Evidence Discipline**
   - Verify surrounding callers/callees via `read` or `grep` before asserting a bug.
   - Include exact file paths and line numbers for every reported finding.
