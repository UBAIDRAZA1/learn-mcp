export const WIDGET_BASE_CSS = `
:root {
  color-scheme: light dark;
  --bg: var(--color-background-primary, #ffffff);
  --surface: var(--color-background-secondary, #f8fafc);
  --fg: var(--color-text-primary, #0f172a);
  --muted: var(--color-text-secondary, #64748b);
  --border: var(--color-border-primary, #e2e8f0);
  --accent: #0f766e;
  --accent-fg: #ffffff;
  --badge-ok-bg: #dcfce7;
  --badge-ok-fg: #166534;
  --badge-warn-bg: #fef3c7;
  --badge-warn-fg: #92400e;
  --badge-err-bg: #fee2e2;
  --badge-err-fg: #991b1b;
  --radius: 10px;
}

:root.dark {
  --bg: var(--color-background-primary, #0b1220);
  --surface: var(--color-background-secondary, #111a2e);
  --fg: var(--color-text-primary, #f1f5f9);
  --muted: var(--color-text-secondary, #94a3b8);
  --border: var(--color-border-primary, #1e293b);
  --accent: #14b8a6;
  --accent-fg: #042f2e;
  --badge-ok-bg: #052e16;
  --badge-ok-fg: #86efac;
  --badge-warn-bg: #451a03;
  --badge-warn-fg: #fde68a;
  --badge-err-bg: #450a0a;
  --badge-err-fg: #fca5a5;
}

* {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: var(--font-sans, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif);
  font-size: 14px;
  line-height: 1.45;
}

.sr-root {
  padding: 12px;
}

.sr-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px;
}

.sr-header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.sr-title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
}

.sr-sub {
  color: var(--muted);
  font-size: 12px;
}

.sr-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.sr-btn {
  appearance: none;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  border-radius: 7px;
  padding: 6px 11px;
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
}

.sr-btn:hover:not(:disabled) {
  border-color: var(--accent);
}

.sr-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.sr-btn-primary {
  background: var(--accent);
  color: var(--accent-fg);
  border-color: var(--accent);
}

.sr-table-wrap {
  width: 100%;
  overflow-x: auto;
}

table.sr-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

table.sr-table th,
table.sr-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}

table.sr-table th {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

table.sr-table tbody tr:hover {
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}

.sr-num {
  text-align: right !important;
  font-variant-numeric: tabular-nums;
}

.sr-badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}

.sr-badge-completed {
  background: var(--badge-ok-bg);
  color: var(--badge-ok-fg);
}

.sr-badge-cancelled {
  background: var(--badge-err-bg);
  color: var(--badge-err-fg);
}

.sr-badge-refunded {
  background: var(--badge-warn-bg);
  color: var(--badge-warn-fg);
}

.sr-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 8px;
  margin-bottom: 12px;
}

.sr-kpi {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
}

.sr-kpi-label {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
}

.sr-kpi-val {
  font-size: 18px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.sr-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 10px;
}

.sr-field label {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}

.sr-input,
.sr-select {
  width: 100%;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--fg);
  font-size: 13px;
}

.sr-error {
  border: 1px solid var(--badge-err-fg);
  background: var(--badge-err-bg);
  color: var(--badge-err-fg);
  border-radius: 8px;
  padding: 8px 10px;
  margin-bottom: 10px;
  font-size: 13px;
}

.sr-success {
  border: 1px solid var(--badge-ok-fg);
  background: var(--badge-ok-bg);
  color: var(--badge-ok-fg);
  border-radius: 8px;
  padding: 10px 12px;
  margin-top: 10px;
  font-size: 13px;
}
`;
