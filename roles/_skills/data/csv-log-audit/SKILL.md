---
id: data/csv-log-audit
name: CSV & Log Data Audit
description: Deterministic inspection of CSV, JSON, and log datasets for schema integrity, anomalies, metrics, and metric-definition consistency.
version: 1.0.0
required_tools:
  - read
  - grep
tags:
  - data
  - analytics
  - logs
---

When auditing structured data files (CSV, TSV, JSON, NDJSON) or service logs:

1. **Validate Schema & Completeness**
   - Inspect headers, units, timezones, null/missing values, and duplicate keys before aggregating.
   - Flag truncated files, mixed units, or malformed rows explicitly instead of guessing.
2. **Quantify & Cross-Check**
   - Report exact counts, totals, percentiles, or time ranges observed from the source data.
   - Separate verified observations from hypotheses about business or operational causes.
3. **Actionable Summary**
   - Present key metrics and top anomalies in a compact table followed by prioritized follow-up checks.
