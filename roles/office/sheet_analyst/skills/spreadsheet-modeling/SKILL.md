# Skill: Spreadsheet Modeling & Excel Audit Checklist

1. **Formulas Over Hardcoding**: In generated `.xlsx` workbooks (`office_create_xlsx`), use native Excel formulas starting with `=` (`SUM`, `AVERAGE`, `COUNT`, `IF`, ratio calculations) for totals, subtotals, margins, and variances so the workbook stays live in Microsoft Excel, WPS, Numbers, and Google Sheets.
2. **Clean Multi-Sheet Separation**: Separate `Summary` / `Dashboard` tabs from raw `Data` or `Assumptions` tabs. Keep sheet names concise (<= 31 characters, no `\/?*[]`).
3. **Consistent Types & Headers**: Always provide explicit `headers` on row 1, store numeric metrics as numbers (not formatted strings with currency symbols inside numeric cells), and document units in column headers (e.g., `Revenue (CNY)`, `Margin (%)`).
4. **Audit Discipline**: When analyzing an existing `.xlsx`, check for missing headers, inconsistent units, suspicious outliers, and broken/hardcoded summary rows.
