# Client Validation & Handover — Stockroom Inventory

> **Validation status:** This is a proposed demo handover, not evidence of a real client interview or live demo. Replace assumptions and draft acceptance tests with the client's own words after validation.

## 1. Example Client Profile & Discovery Assumptions (Not Yet Interviewed)

- **Example client:** **Crescent Retail Supply**, a fictional regional wholesaler used in the demo data.
- **Assumptions to validate with a real client:**
  1. Warehouse leads track stock movements in two disconnected spreadsheets; stockouts on fast-moving label rolls are noticed only when customer orders fail.
  2. Managers approve purchase orders over email threads with no record of lead-time SLA or damaged-goods RMA terms.
  3. Warehouse staff refuse to learn a complex ERP web UI — they already live in Claude Desktop and ChatGPT during daily fulfillment.

## 2. One-Page Proposal

- **Scope (Included):**
  - Multi-tenant remote MCP server (**Stockroom Inventory**) running on Cloudflare Workers with OAuth login & staff/manager roles.
  - 3NF inventory & PO schema on Neon Postgres with Row-Level Security (`inv_suppliers`, `inv_products`, `inv_stock_movements`, `inv_purchase_orders`).
  - Four intent-chosen React UI screens (`StockTable`, `ReorderForm`, `PurchaseOrders`, `InventoryDashboard`).
  - **4 candidate extras in this demo:** `pgvector` supplier policy search, Durable Object multi-message PO draft + rate limiter, manager PO approval Workflow (with plain tool fallback), and a `weekly-reorder-review` Skill over MCP. Confirm each need with the client before calling it client-justified.
- **Out of Scope (Deferred to Phase 2):**
  - Self-serve Stripe billing & public directory listing (Crescent pays a flat private-deploy retainer), dedicated Enterprise Neon branch, CSV batch queues, and push Event webhooks.

## 3. Pricing & Underlying Infrastructure Costs

- **Proposed Client Price:** **\$199 / month** setup + hosting retainer (up to 25 staff seats across Crescent's branches).
- **Preliminary monthly platform-cost estimate (not measured):**
  - Cloudflare Workers Paid base (\$5/mo shared across tenants → ~\$0.50/tenant), Durable Objects + D1 (< \$0.40/mo), Workers AI `@cf/baai/bge-m3` embeddings (< \$0.15/mo).
  - Neon Launch / Pro Postgres branch (~ \$2.00–\$4.00/mo amortized).
  - **Total COGS:** ~\$3–\$5/month/workspace (~97% gross margin excluding FDE support time).

## 4. Client Demo Feedback & Revisions (Pending)

No client demo has been recorded yet. Do not treat the following features as client feedback or acceptance until a real client has reviewed them:

- The stock table has a **Low Stock Only** filter, and supplier notes are treated as untrusted reference data.
- Staff can assemble multi-SKU purchase-order drafts with `add_to_po_draft` before reviewing them with `submit_po_draft`.

## 5. Draft Acceptance Tests (Not Yet Client-Approved or Run)

| # | Draft acceptance test | Verification basis | Status |
| --- | --- | --- | --- |
| 1 | *"When I ask what items are running low, show only low-stock SKUs with a quick Reorder button."* | `list_inventory` + Stock Table widget; verify in a client | Not run |
| 2 | *"If a PO is over \$500, hold it until a manager approves it."* | `create_purchase_order` + approval Workflow; verify end to end | Not run |
| 3 | *"Let staff look up supplier return rules and say when the handbook doesn't answer."* | `search_supplier_policy`; run `npm run embed` and `npm run eval:retrieval` against the configured Worker | Not run |
| 4 | *"Never let another company see our stock quantities."* | `npm run test:db` checks forced RLS on the shared and enterprise Neon databases; prompt-injection behavior still needs client testing | RLS check passed; client test pending |
| 5 | *"Make sure staff can't cancel a PO or remove a team member without confirmation."* | HMAC confirmation-token unit tests pass in `npm test`; confirm the full flow in a client | Unit check passed; client test pending |
