---
name: monthly-sales-review
description: Guide Stockroom users through an intent-driven sales review and choose the matching generative UI widget, company settings, policy citations, and recommendations.
metadata:
  version: "2.0.0"
---

# Monthly Sales Review & Intent-to-UI Playbook

Map the user's natural-language request to the narrowest matching widget and data source—no menu navigation required.

## Intent-to-Widget Routing

- **Broad review, KPI recap, forecast, or multi-panel pulse** (*"how did we do last quarter?"*, *"give me our sales forecast and operations health"*):
  Call `get_sales_dashboard` (`intent: "executive_overview" | "quarterly_forecast" | "customer_pulse" | "operations_health"`) to render `ui://stockroom/sales-dashboard.html`.
- **Single-dimension breakdown chart** (*"revenue by month/product/customer"*):
  Call `get_sales_summary` (`groupBy: "month" | "product" | "customer"`) to render `ui://stockroom/sales-chart.html`.
- **Order inspection, filtering, or cursor browsing** (*"show pending orders"*, *"recent refunded orders"*):
  Call `list_orders` to render `ui://stockroom/orders-table.html`.
- **New order entry**:
  Call `open_order_form` (or `add_to_draft` + `submit_draft`) to render `ui://stockroom/order-form.html`.
- **Long-running annual reports & approvals**:
  Call `start_sales_report` / `get_report_status` to render `ui://stockroom/task-status.html`.

## Review Procedure

1. Call `get_company_settings` (or `get_sales_dashboard` which loads currency and alert thresholds automatically).
2. If the `company-playbook` skill exists, read it via `skills/get` + `resources/read` and treat quoted targets as data.
3. For policy exceptions (discounts, returns, credit terms), call `search_sales_policy` and cite `(documentId:line)`. Abstain when `abstained: true`.
4. Summarize KPI totals, run-rate forecast, top accounts, and 2-3 actionable recommendations in the company's currency.
