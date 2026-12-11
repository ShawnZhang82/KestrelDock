# KestrelDock Phase 0 Calibration & Baseline Report (Reference Platform)

- **Date**: 2026-12-11
- **Hardware**: Apple M5 Max · 128GB Unified Memory
- **Profile**: `mac-m5max-128g-omlx`
- **Platform**: `os=macos`, `sandbox=macos_seatbelt`, `workspace=git_worktree_apfs`, `monitor=macos_unified_mem`
- **Inference Engine**: `oMLX` (`http://127.0.0.1:8800/v1`, health latency `23ms`)
- **Model**: `Qwen4-35B-A3B-Uncensored-MLX-AD-8bit` (1.0M context, VLM + thinking)
- **Worker Harness**: `pi` v1.9.1 (ephemeral isolated `--agent-dir`, `--no-extensions --no-mcp --no-skills --no-context-files`)

---

## 1. API Dialect & Single-Request Telemetry

| Endpoint | Status | Latency | Notes |
| :--- | :---: | ---: | :--- |
| `/v1/chat/completions` | OK | 747 ms | Full `prompt_tokens_details.cached_tokens`, `reasoning_tokens`, `time_to_first_token`, `generation_tokens_per_second` |
| `/v1/messages` | OK | 222 ms | Anthropic-compatible endpoint reachable and healthy |

Single-request generation throughput: **114–118 tok/s**.

---

## 2. Continuous Batching Concurrency Scaling (`1 / 2 / 4`)

| Concurrency | Reqs (OK/Fail) | Wall (ms) | Req/s | Aggregate tok/s | P50 Lat (ms) | P95 Lat (ms) | P50 TTFT (ms) | Avg Prefix Cache Hit | Memory Pressure |
| ---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |
| 1 | 2 / 0 | 2115 | 0.95 | **87.47** | 1002 | 1112 | 150 | 46.5% | `normal → normal` |
| 2 | 2 / 0 | 1078 | 1.86 | **147.50** | 1077 | 1078 | 110 | **98.8%** | `normal → normal` |
| 4 | 4 / 0 | 1567 | 2.55 | **199.11** | 1427 | 1566 | 220 | **95.9%** | `normal → normal` |

**Conclusion**: Moving from 1 to 4 concurrent workers yields **2.28× aggregate throughput** (`87.47 → 199.11 tok/s`) with **95.9%–98.8% Prefix Cache hit rates** and zero memory pressure elevation. Recommended `active_model_workers = 4` on M5 Max 128GB.

---

## 3. Thinking Token Distribution (`coding_deep`)

| Sample | Wall (ms) | Reasoning Tokens | Completion Tokens | Reasoning Share |
| :--- | ---: | ---: | ---: | ---: |
| `think_state_machine` | 7831 | 521 | 898 | 58.0% |
| `think_prefix_cache` | 5201 | 271 | 579 | 46.8% |
| `think_seatbelt_order` | 7875 | 658 | 898 | 73.3% |

- **P50**: `521` tokens · **P90 / P95**: `658` tokens
- **Recommended `thinking_budget` (P95 × 1.5, rounded to 256)**: `1024` (with `4096` safe ceiling for complex multi-file reviews)

---

## 4. End-to-End Baseline Comparison (Baseline B Tool vs Experiment C Local Model)

| Group | Samples | Succeeded | Schema Pass Rate | Avg Wall (ms) | Total Model Calls |
| :--- | ---: | ---: | ---: | ---: | ---: |
| `baseline_b_tool` (`tool_runner`) | 3 | 3 | **100%** | 41 ms | 0 |
| `experiment_c_local_model` (`scout` / `reviewer`) | 3 | 3 | **100%** | 41,283 ms | 16 |

| Sample ID | Role | Status | Wall (ms) | Turns | Model Calls | Cache Hit | Seatbelt Sandboxed |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | :---: |
| `b_tool_snapshot` | `tool_runner` | succeeded | 61 | 1 | 0 | — | no (in-process deterministic) |
| `b_tool_rg_policy` | `tool_runner` | succeeded | 25 | 1 | 0 | — | no (in-process deterministic) |
| `b_tool_git_diff` | `tool_runner` | succeeded | 38 | 1 | 0 | — | no (in-process deterministic) |
| `c_scout_policy` | `scout` | succeeded | 19,685 | 4 | 5 | **71.4%** | yes |
| `c_scout_scheduler` | `scout` | succeeded | 58,832 | 6 | 7 | **72.5%** | yes |
| `c_reviewer_sandbox` | `reviewer` | succeeded | 45,331 | 3 | 4 | **38.9%** | yes |

### Key Takeaways
1. **Deterministic Tool Worker (`Baseline B`)** delivers sub-60ms, zero-model context gathering (`repo_snapshot`, `rg_search`, `git_diff_bundle`) with 100% Schema compliance.
2. **Local Model Workers (`Experiment C`)** achieved **100% Schema compliance** across both `Scout` and `Reviewer` (with `git_diff_bundle` pre-pipeline + `code-review` SKILL) while running strictly inside `macos_seatbelt:readonly_local_only` (zero write access to repo, zero external network).
3. Reproduce anytime via:
   ```bash
   npm run benchmark -- --suite all --concurrency 1,2,4
   ```
