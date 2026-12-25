---
id: office/spreadsheet-modeling
name: Spreadsheet Modeling & Excel Audit
description: Checklist for building formula-driven Excel (.xlsx) workbooks and auditing spreadsheet accuracy.
version: 1.0.0
required_tools:
  - office_create_xlsx
tags:
  - office
  - xlsx
  - analysis
---

1. **Formulas Over Hardcoding**: In generated `.xlsx` workbooks (`office_create_xlsx`), use native Excel/Sheets-compatible formulas starting with `=` (`SUM`, `AVERAGE`, `COUNT`, `IF`, `COUNTIF`, ratio/variance formulas) for totals, subtotals, margins, and variances.
2. **Clean Multi-Sheet Separation**: Separate `Summary` / `Dashboard` tabs from raw `Data` or `Assumptions` tabs. Keep sheet names concise (<= 31 characters, no `\/?*[]`).
3. **Consistent Types & Headers**: Provide explicit `headers` on row 1, store numeric metrics as numbers (not currency-formatted strings), and document units in column headers (e.g., `Revenue (CNY)`, `Margin (%)`).
4. **Audit Discipline**: When analyzing an existing `.xlsx`, check for missing headers, inconsistent units, suspicious outliers, and broken or hardcoded summary rows.
