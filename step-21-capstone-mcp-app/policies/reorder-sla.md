# Supplier Lead Times & Reorder SLA
1. Title: Reorder Thresholds and Purchase Order SLAs
2. Standard Hardware Replenishment: Approved hardware suppliers ship within 5 business days with Net-30 invoicing terms.
3. Manager Approval Gate: Purchase orders exceeding the company's auto-approve dollar threshold must pause for a manager's explicit approval before dispatch.
4. Safety Stock Rule: Trigger a reorder draft whenever on_hand stock drops at or below the SKU's configured reorder_point.
5. Express Freight Escalation: Rush air restocks for zero-stock critical SKUs require written manager sign-off and cap surcharge at 8 percent of PO value.
