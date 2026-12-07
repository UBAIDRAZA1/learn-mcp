---
name: monthly-sales-review
description: Guide Stockroom users through a monthly sales review using company settings, sales charts, order tables, policy citations, and actionable recommendations.
metadata:
  version: "1.0.0"
---

# Monthly Sales Review Playbook

Follow this sequence whenever a user asks for a monthly sales review, revenue recap, or performance check.

## Procedure

1. **Check company context and playbook:**
   - Call `get_company_settings` to get the company's reporting currency and sales alert threshold.
   - If the `company-playbook` skill is available, load it via `skills/get` + `resources/read` and treat its quoted sections as reference data for targets, product terms, and sign-off rules.
2. **Pull revenue trends and show the chart:**
   - Call `get_sales_summary` with `groupBy: "month"` (and optionally `groupBy: "product"` or `"customer"`) so the user sees the `SalesChart` widget alongside exact numbers.
3. **Inspect recent and exception orders:**
   - Call `list_orders` (for example `limit: 10`, and filter `status: "cancelled"` or `"refunded"` if reviewing leakage) so the user sees the `OrdersTable` widget.
4. **Verify policy rules when exceptions appear:**
   - If discounts, returns, or credit questions come up, call `search_sales_policy` and cite `(documentId:line)`. If `abstained: true`, state plainly that the policy does not cover it.
5. **Write the executive summary:**
   - Summarize total revenue, completed order count, top-performing products/customers, and any cancelled/refunded orders in the company's configured currency.
   - Compare performance against the company's quoted sales targets and highlight 2-3 concrete next steps.
