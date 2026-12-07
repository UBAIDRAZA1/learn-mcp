https://learn-mcp-step-12.ubaid-raza.workers.dev/mcp

# Step 12: Background Work with Queues

## What I built

- Cloudflare Queue `order-imports` + dead-letter queue `order-imports-dlq` bound in [`wrangler.jsonc`](./wrangler.jsonc) (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "order-imports-dlq"`).
- Neon migration [`db/migrations/0009_imports_and_idempotency.sql`](./db/migrations/0009_imports_and_idempotency.sql) adding `public.imports` and `public.import_row_results` with forced row-level security (`app.tenant_id`), `REVOKE TRUNCATE`, and least-privilege `stockroom_app` grants.
- [`bulk_import_orders`](./src/imports.ts): checks write rate limit via `UserState`, validates CSV header (`customer_id,order_date,product_id,quantity`) and limits (`<= 500` rows, `<= 100,000` chars), records the job in Neon, enqueues 50-row batches tagged with the Step 7 tenant envelope, and returns `importId` immediately.
- Worker [`queue(batch, workerEnv)`](./src/index.ts) consumer:
  - Re-checks the caller's live D1 membership and role right before processing each batch; if removed or demoted mid-import, stops the batch and marks the import `refused` with a reason.
  - Inserts orders inside the tenant router (RLS active) keyed deterministically by `(importId, rowNumber)` + `public.import_row_results` so redeliveries never duplicate rows or miscount progress.
  - Acks permanent row-level validation failures (recording exact per-row reasons) and calls `msg.retry()` only on transient database/network failures.
- [`get_import_status`](./src/index.ts): read-only status tool scoped strictly to `(tenant.orgId, tenant.userId)` returning progress, finished flag, refusal reason, and up to 10 summarized failed rows.

## Future file-upload architecture note (Experimental File Uploads)

Right now `bulk_import_orders` receives CSV text inside tool arguments (bounded at 100,000 characters / 500 rows to protect model context). Once MCP clients adopt the experimental **File Uploads extension**, `bulk_import_orders` would request or return a short-lived pre-signed Cloudflare R2 upload target under an `org:<orgId>:imports/<importId>.csv` key so large files stream straight from client to R2 without passing CSV bytes through the model context, and the Worker queue consumer would stream chunks directly from R2.

## Cloudflare Dashboard (Queues & DLQ)

- **Workers & Pages -> Queues -> `order-imports`** & **`order-imports-dlq`** show backlog depth, consumer throughput, retry attempts, and dead-lettered messages.

## Sample CSV & testing prompts (Claude & ChatGPT)

Use the CSV below (`CUST-999` doesn't exist, row 3 has a bad date) to verify both valid imports and per-row failure reporting:

```csv
customer_id,order_date,product_id,quantity
CUST-01,2026-12-01,SKU-POS-01,2
CUST-999,2026-12-01,SKU-POS-01,1
CUST-01,not-a-date,SKU-SCN-02,3
CUST-01,2026-12-02,SKU-SCN-02,4
```

1. Start import: *"Run `bulk_import_orders` with this CSV: ..."*
2. Poll until finished: *"Call `get_import_status` for that import ID until `finished` is true, and list the succeeded rows vs failed row reasons."*

## Local & live verification results (2026-12-04)

- **Queues provisioned:** `order-imports` and `order-imports-dlq` created via `wrangler queues create` and bound in [`wrangler.jsonc`](./wrangler.jsonc) as producer (`ORDER_IMPORTS_QUEUE`) and consumer (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `dead_letter_queue: "order-imports-dlq"`).
- **Neon migrations & roles:**
  - `db:migrate`: applied migrations `0001` through `0009` (`public.imports`, `public.import_row_results` with forced RLS + `REVOKE TRUNCATE`) on the Shared branch.
  - `db:migrate-all`: brought both Shared and Enterprise branches up to migration `0009`.
  - `db:setup-role` + `setup-connector-role.mjs --enterprise`: verified least-privilege `stockroom_app` (`rolbypassrls: false`, `can_truncate_orders: false`) on both branches.
  - Seeded tenant data (`seed-company.mjs` + `company_playbooks`) for Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) and Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`).
- **Database connection fallback note:** The Cloudflare account has reached the 10-Hyperdrive limit across Steps 6–11 (API error `2019`), so `learn-mcp-step-12` routes Shared and Enterprise tenant queries over Worker secrets `CONNECTOR_DATABASE_URL` and `ENTERPRISE_CONNECTOR_DATABASE_URL` (least-privilege `stockroom_app` Neon pooler URLs with `NOBYPASSRLS`) pushed via `npm run secrets:push`. All earlier steps remain live and untouched.
- **Deployed Worker:** `https://learn-mcp-step-12.ubaid-raza.workers.dev` (Version ID `26f1bc88-c2c2-42ab-ba27-ab5605a3012d`, startup time `223 ms`), binding `USER_STATE` DO, `ORDER_IMPORTS_QUEUE`, `DB`, `SETTINGS_KV`, and `AI`.
- **Embeddings & retrieval eval:**
  - `npm run embed`: embedded 3 policy docs (12 passages) + 7 products for both Shared and Enterprise via Workers AI `@cf/baai/bge-m3`.
  - `npm run eval:retrieval` (live pgvector): `foundInTop3=10/10 (100.0%)`, `correctAbstentions=2/2 (100.0%)`.
- **Typecheck & tests:**
  - `tsc --noEmit`: 0 errors.
  - `npm test`: **43/43 passed** (`0` failed, `0` skipped), including [`test/queues.node.test.mjs`](./test/queues.node.test.mjs) (CSV validation, at-least-once idempotency, mid-import D1 removal refusal, transient retry, wrangler/consumer wiring), live pgvector isolation, and live cross-tenant RLS isolation.
- **Live HTTP smoke checks:**
  - `GET /` -> `200`
  - `GET /.well-known/oauth-protected-resource` -> `200`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200`
  - `POST /mcp` (unauthenticated) -> `401 Bearer resource_metadata="https://learn-mcp-step-12.ubaid-raza.workers.dev/.well-known/oauth-protected-resource/mcp"`

## Claude and ChatGPT tests

- Connected both clients to the live Step 12 `/mcp` endpoint and submitted the four-row sample CSV through `bulk_import_orders`.
- Confirmed the tool returned an import ID while the job was queued, then checked it with `get_import_status` until `finished: true`.
- Both clients reported **2 of 4 rows succeeded** and **2 failed**, with row-specific reasons: unknown customer `CUST-999` and invalid date `not-a-date`.
