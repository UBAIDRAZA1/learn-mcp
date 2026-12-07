https://learn-mcp-step-06.ubaid-raza.workers.dev/mcp

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

## Architecture summary

- **Auth database (Cloudflare D1):** Keeps Better Auth users, sessions, OAuth clients, and company memberships in `learn-mcp-auth` (`e4ec3c44-046c-476f-83ec-b832fd5df8ad`).
- **Pooled Neon access (Cloudflare Hyperdrive + `pg`):** Connects through Cloudflare Hyperdrive (`env.HYPERDRIVE.connectionString`) with query caching **disabled** (`--caching-disabled=true`). Caching must be off because Hyperdrive's query cache does not key on transaction-local `app.tenant_id`, so cached results could leak another company's rows.
- **Neon branching:** Step 6 separates a `step-06` production branch from a `dev` branch created from it for local testing, keeping Step 5's `step-05` branch untouched.
- **Two database roles:**
  - `neondb_owner` (migrations only via `DATABASE_URL`): owns tables and runs `db:migrate` (`0001`–`0005`).
  - `stockroom_app` (Worker connector role via Hyperdrive / `CONNECTOR_DATABASE_URL`): created with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, granted `SELECT, INSERT, UPDATE, DELETE` on `public` business tables and `SELECT` on `staging.flat_sales`, and denied `CREATE` and `TRUNCATE`.

## Row-level security & lesson 19.10 gap closures

- **Forced RLS on every business table:** Migration [`0005_rls_and_least_privilege.sql`](./db/migrations/0005_rls_and_least_privilege.sql) runs `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on `public.customers`, `public.categories`, `public.products`, `public.orders`, `public.order_items`, `staging.flat_sales`, `staging.sales_1nf`, and `staging.order_items_2nf`.
- **Fail-closed `USING` and `WITH CHECK`:** Every table policy enforces `org_id = current_setting('app.tenant_id', true)` on both reads/updates/deletes (`USING`) and inserts/updates (`WITH CHECK`). When `app.tenant_id` is unset, Postgres returns `NULL`, failing closed with 0 visible rows and rejecting writes.
- **One `forTenant` transaction helper:** [`createTenantRunner`](./src/db.ts) opens a transaction, runs `SELECT set_config('app.tenant_id', $1, true)` using the verified OAuth token's `orgId`, executes tool queries, and commits/rolls back before closing the client so pooled Hyperdrive connections never carry a prior tenant.
- **Gaps closed outside RLS (lesson 19.10):**
  - Company (`org_id`) in every primary, unique, and foreign key.
  - Identical recoverable "not found" errors whether a `customerId` or `productId` is missing or belongs to another company.
  - No `SECURITY DEFINER` functions, no non-`security_invoker` views, and no `TRUNCATE` privileges for `PUBLIC` or `stockroom_app`.
  - Hyperdrive query caching disabled.
  - Database rows and PII kept out of logs and error responses (`sanitizeToolFailure`).

## Production MCP tools

- `list_orders`: Keyset cursor pagination (`nextCursor`) and filters (`dateFrom`, `dateTo`, `customerId`, `productId`, `status`) keeping responses bounded for model context.
- `get_sales_summary`: Totals and grouped breakdowns by `month`, `product`, or `customer` with optional date bounds.
- `create_order`: Strict Zod validation + single-transaction insert into `public.orders` and `public.order_items`, looking up each product's current catalog `unit_price` inside the transaction.
- Retained Step 5 read-only tools (`describe_schema`, `answer_business_question`, `compare_designs`) and `list_company_members`, with all Postgres calls routed through `forTenant`.

## Prompts to test in Claude and ChatGPT

1. **Page through orders:** "List our 5 most recent completed orders, then fetch the next page using the cursor."
2. **Sales summary:** "Give me a sales summary grouped by product and by customer for 2026."
3. **Create an order (transactional write):** "Create a new order for customer `CUST-01` buying 2 of `SKU-POS-01` and 3 of `SKU-LBL-02`, then list recent orders to confirm it appears."
4. **Confirm Hyperdrive:** Check Cloudflare Dashboard -> **Workers & Pages** -> **Hyperdrive** -> `learn-mcp-step-06-db` **Metrics / Query Logs** (and `wrangler tail learn-mcp-step-06`) after running the prompts above.

## Verification status (2026-12-03)

- `npm.cmd test`: passed, 18 tests, including the row-level-security data matrix and cursor output.
- `npx.cmd tsc --noEmit`: passed. `npm.cmd run deploy -- --dry-run`: passed.
- Live OAuth discovery returned 200; an unauthenticated `/mcp` request returned the expected 401 challenge.
