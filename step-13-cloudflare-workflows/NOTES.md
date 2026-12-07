https://learn-mcp-step-13.ubaid-raza.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows

## What I built

- Bound [`GenerateSalesReportWorkflow`](./src/sales-report-workflow.ts) (`generate-sales-report` -> `SALES_REPORT_WORKFLOW`) in [`wrangler.jsonc`](./wrangler.jsonc) inside the same Worker that serves `/mcp`.
- Neon migration [`db/migrations/0010_sales_reports.sql`](./db/migrations/0010_sales_reports.sql) adding `public.sales_reports` with forced row-level security (`app.tenant_id`), `REVOKE TRUNCATE`, and least-privilege `stockroom_app` grants.
- Durable step breakdown in [`src/reports.ts`](./src/reports.ts):
  1. `init-report`: re-checks D1 membership and initializes the run row idempotently (`ON CONFLICT DO UPDATE`).
  2. `read-orders-page-<N>`: keyset-paginated reads (`ORDER BY order_date ASC, order_id ASC`, 100 orders/page, exponential retries) through the Step 7 tenant router.
  3. `compute-and-save-draft`: computes year totals plus `byMonth`, `byProduct`, and `byCustomer` summaries and saves draft output while moving to `waiting_approval`.
  4. `pause-before-approval` (`step.sleep`) + `wait-for-manager-approval` (`step.waitForEvent("report-approval", timeout="7 days")`): hibernates at zero CPU cost while waiting for an admin.
  5. `publish-report`: re-checks live D1 authority right before publishing (both that the approver is still an `admin` and the starter is still a member); refuses if either lost authority, otherwise commits `published` idempotently.
- MCP tools in [`src/index.ts`](./src/index.ts): `start_sales_report` (rate-limited via `UserState`, returns `runId` immediately), `get_report_status` (returns current durable step, live Workflow status, and computed summary scoped to the caller's company), and `approve_report` (admin-only, sends `"report-approval"` event).

## Cloudflare Dashboard (Workflows & Retries)

- **Workers & Pages -> Workflows -> `generate-sales-report`** shows every instance (`RPT-...`), step-by-step execution timeline, `sleep`/`waitForEvent` hibernation state, retry attempts, and outputs.

1. Start report: *"Start an annual sales report for 2026 using `start_sales_report`."*
2. Poll until waiting for approval: *"Call `get_report_status` for that `runId` until it reaches `waiting_approval`, and show the computed totals and monthly breakdown."*
3. Approve & confirm published: *"Approve that sales report using `approve_report`, then call `get_report_status` again until `status` is `published`."*

## Local & live verification results (2026-12-04)

- **Workflow & Queue isolation:** [`wrangler.jsonc`](./wrangler.jsonc) binds `SALES_REPORT_WORKFLOW` (`generate-sales-report` -> `GenerateSalesReportWorkflow`) and isolated Step 13 queues (`order-imports-step-13` / `order-imports-step-13-dlq`, keeping Step 12's `order-imports` consumer untouched).
- **Neon migrations & roles:**
  - `db:migrate`: applied migrations `0001` through `0010` (`public.sales_reports` with forced RLS + `REVOKE TRUNCATE`) on the Shared branch.
  - `db:migrate-all`: applied migrations `0007` through `0010` to Enterprise so both branches are at `0010`.
  - `db:setup-role` + `setup-connector-role.mjs --enterprise`: configured least-privilege `stockroom_app` (`rolbypassrls: false`, `can_truncate_orders: false`) on both branches.
  - Seeded tenant data (`seed-company.mjs` + `company_playbooks`) for Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) and Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`), confirming 20 orders in `2026` on each.
- **Database connection fallback note:** Because the Cloudflare account's 10-Hyperdrive quota is already allocated to Steps 6–11, `learn-mcp-step-13` pushes and reads least-privilege `stockroom_app` Neon pooler secrets (`CONNECTOR_DATABASE_URL`, `ENTERPRISE_CONNECTOR_DATABASE_URL`) directly while keeping earlier steps live.
- **Deployed Worker:** `https://learn-mcp-step-13.ubaid-raza.workers.dev` (Version ID `0e1cf6f3-b33d-4f62-a06b-657475bd4569`, startup time `300 ms`), binding `SALES_REPORT_WORKFLOW`, `USER_STATE` DO, `ORDER_IMPORTS_QUEUE`, `DB`, `SETTINGS_KV`, and `AI`.
- **Embeddings & retrieval eval:**
  - `npm run embed`: embedded 3 policy docs (12 passages) + 7 products for both Shared and Enterprise via Workers AI `@cf/baai/bge-m3`.
  - `npm run eval:retrieval` (live pgvector): `foundInTop3=10/10 (100.0%)`, `correctAbstentions=2/2 (100.0%)`.
- **Typecheck & tests:**
  - `tsc --noEmit`: 0 errors.
  - `npm test`: **47/47 passed** (`0` failed, `0` skipped), including [`test/workflows.node.test.mjs`](./test/workflows.node.test.mjs) (durable replay idempotency, tenant isolation, admin-only approval, mid-run approver demotion refusal before publish, timeout refusal, and RLS migration check) plus live pgvector and cross-tenant RLS isolation.
- **Live HTTP smoke checks:**
  - `GET /` -> `200`
  - `GET /.well-known/oauth-protected-resource` -> `200`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200`
  - `POST /mcp` (unauthenticated) -> `401 Bearer resource_metadata="https://learn-mcp-step-13.ubaid-raza.workers.dev/.well-known/oauth-protected-resource/mcp"`
- 
## Claude and ChatGPT tests

- Connected both clients to the live Step 13 `/mcp` endpoint and started a 2026 annual sales report.
- In both clients, checked the Workflow until `waiting_approval`, reviewed its computed report, approved it, and confirmed the final status was `published` with `finished: true`.
- The report showed **20 orders**, **18 completed orders**, **123 units sold**, and **$9,435 annual revenue**. ChatGPT also displayed the monthly revenue chart and breakdown.
