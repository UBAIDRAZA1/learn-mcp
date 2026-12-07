https://learn-mcp-step-15.ubaid-raza.workers.dev/mcp

# Step 15: Events

## What I built

- **MCP Events extension (`io.modelcontextprotocol/events`) in [`src/events.ts`](./src/events.ts):**
  - Advertises `capabilities.extensions["io.modelcontextprotocol/events"]` (`deliveryModes: ["poll", "push", "webhook"]`, `eventTypes: ["order.created", "sales.threshold_reached"]`, `deduplication: { field: "eventId" }`) and registers `events/subscribe`, `events/unsubscribe`, and `events/poll`.
  - Defines two small, non-PII domain events:
    1. `order.created`: `orderId`, `orderDate`, `customerId`, sanitized `customerName`, `itemCount`, `orderTotal`, `currency`.
    2. `sales.threshold_reached`: `month` (`YYYY-MM`), `totalRevenue`, `threshold`, `orderId`, `currency`, `suggestedAction: "generate_sales_report"`.
- **Non-blocking Queue delivery + Per-user `UserState` DO + Deduplication:**
  - `create_order` and `submit_draft` publish `order.created` asynchronously onto `EVENTS_QUEUE` (`stockroom-events-step-15` -> `stockroom-events-step-15-dlq`), never blocking order creation.
  - [`processDomainEventBatch`](./src/events.ts) carries the Step 7 `tenantEnvelope`, verifies live D1 membership, stores each event idempotently in [`public.domain_events`](./db/migrations/0012_domain_events.sql) (`PRIMARY KEY (org_id, event_id)`), and fans out ONLY to live D1 members subscribed in the same company via [`UserState`](./src/user-state.ts) DO (`seenEventIds` dedup + per-month `thresholdCrossed` state + optional signed `webhook` POST).
  - Evaluating `order.created` checks completed revenue for that month against each subscriber's `monthlyThreshold` and emits `sales.threshold_reached` once per threshold crossing.
- **Fallbacks & Event-driven Tasks:**
  - `subscribe_events` configures `order.created` / `sales.threshold_reached` subscriptions and threshold cleanly.
  - `list_recent_events` provides a fallback polling tool for clients without native Events support.
  - `react_to_event` turns a company-owned domain event into a live `generate_sales_report` Workflow task rendered with [`TaskStatus`](./widgets/src/task-status.tsx).

## Client support status (`io.modelcontextprotocol/events`)

- As noted in [`README.md`](./README.md) and the [MCP Extensions Client Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix):
  - **Claude / Claude Desktop:** Does not natively support the Beta `io.modelcontextprotocol/events` extension yet (all tools, Tasks, Skills, and `list_recent_events` / `subscribe_events` / `react_to_event` work cleanly via standard MCP).
  - **ChatGPT (custom MCP servers):** Webhook-only experimental Event delivery status in matrix; custom tools (`subscribe_events`, `list_recent_events`, `react_to_event`) provide full poll + threshold + workflow functionality there.
  - **MCP Inspector (`npx @modelcontextprotocol/inspector`):** Can inspect advertised `extensions["io.modelcontextprotocol/events"]` capabilities and test `events/subscribe`, `events/poll`, and `events/unsubscribe` directly.

1. Subscribe to both events with a test threshold:
   *"Subscribe me to `order.created` and `sales.threshold_reached` using `subscribe_events` with `monthlyThreshold: 500` and `deliveryMode: "poll"`."*
2. Trigger `order.created` + `sales.threshold_reached`:
   *"Find a customer and product, then call `create_order` with 3 units so monthly completed revenue crosses `$500`."*
3. Verify event delivery & react with a Task + Widget:
   *"Wait 5 seconds for queue processing, call `list_recent_events` to show both `order.created` and `sales.threshold_reached`, then call `react_to_event` on the threshold event and check `get_report_status` until finished."*

## Project defence video (for submission checklist)

- **Recording link (< 5 minutes):** _(Add your Loom / unlisted YouTube defence link before submitting the final form.)_

## Local & live verification results (2026-12-04)

- **Queues & Workflow isolation:** Provisioned `order-imports-step-15` (+ DLQ) and `stockroom-events-step-15` (+ DLQ); bound `SALES_REPORT_WORKFLOW` (`generate-sales-report-step-15`) and `USER_STATE` DO in [`wrangler.jsonc`](./wrangler.jsonc).
- **Neon migrations & roles:**
  - `db:migrate` & `db:migrate-all`: applied migrations `0001` through `0012` (`public.domain_events` and `public.event_subscriptions` under forced RLS + `REVOKE TRUNCATE`) on both Shared and Enterprise branches.
  - `db:setup-role` + `setup-connector-role.mjs --enterprise`: verified least-privilege `stockroom_app` (`rolbypassrls: false`, `can_truncate_orders: false`) on both branches.
  - Seeded tenant data (`seed-company.mjs`) for Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) and Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`).
- **Database connection fallback note:** Because the Cloudflare account's 10-Hyperdrive quota is already allocated to Steps 6–11, `learn-mcp-step-15` uses pushed least-privilege `stockroom_app` Neon pooler secrets (`CONNECTOR_DATABASE_URL`, `ENTERPRISE_CONNECTOR_DATABASE_URL`) while keeping earlier steps live.
- **Deployed Worker:** `https://learn-mcp-step-15.ubaid-raza.workers.dev` (Version ID `32c25f0b-6897-4e86-97f5-6efc61ac50f6`, startup time `213 ms`).
- **Embeddings & retrieval eval:**
  - `npm run embed`: embedded 3 policy docs (12 passages) + 7 products for both Shared and Enterprise via Workers AI `@cf/baai/bge-m3`.
  - `npm run eval:retrieval` (live pgvector): `foundInTop3=10/10 (100.0%)`, `correctAbstentions=2/2 (100.0%)`.
- **Typecheck & tests:**
  - `tsc --noEmit`: `0` errors.
  - `npm test`: **57/57 passed** (`0` failed, `0` skipped), including [`test/events.node.test.mjs`](./test/events.node.test.mjs) (cross-company isolation, DO & DB duplicate-delivery dedup, once-per-crossing `sales.threshold_reached`, `reactToCompanyEvent` -> Task flow, MCP wire protocol `events/subscribe`/`events/poll`/`events/unsubscribe`, and migration `0012` RLS) plus all Step 5–14 & live cross-tenant tests.
- **Live HTTP smoke checks:**
  - `GET /` -> `200`
  - `GET /.well-known/oauth-protected-resource` -> `200`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200`
  - `POST /mcp` (unauthenticated) -> `401` (`Bearer resource_metadata="https://learn-mcp-step-15.ubaid-raza.workers.dev/.well-known/oauth-protected-resource/mcp"`)

## Claude and ChatGPT test evidence

- Both clients connected to the live Step 15 `/mcp` endpoint, subscribed to `order.created` and `sales.threshold_reached` with a `$500` monthly threshold, and created a three-unit order totaling `$747`.
- Project defence recording link: not present in the Step 15 files; the milestone checklist requires adding it before final submission.
