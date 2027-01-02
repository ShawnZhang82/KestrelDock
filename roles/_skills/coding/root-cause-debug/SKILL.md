---
id: coding/root-cause-debug
name: Root-Cause Debugging
description: Systematic bug reproduction, narrow isolation, verified root-cause analysis, and minimal regression-proof fixes.
version: 1.0.0
required_tools:
  - read
  - grep
tags:
  - coding
  - debugging
  - reliability
---

When diagnosing a bug, crash, or unexpected behavior:

1. **Reproduce & Pinpoint First**
   - Read the exact failing code path, error stack, and immediate callers with `read` / `grep` before hypothesizing.
   - Distinguish the root cause from downstream symptoms.
2. **Isolate the Minimal Failure**
   - Identify the exact state transition, input boundary, or race condition that triggers the defect.
   - Check sibling call sites for the same pattern so partial fixes do not leave twins behind.
3. **Minimal Fix & Regression Proof**
   - Propose the smallest safe change that preserves public contracts and security boundaries.
   - Pair every fix with a targeted test case that fails before the change and passes after.
4. **Evidence-Backed Reporting**
   - Cite exact workspace-relative file paths and line ranges for the root cause and fix.
