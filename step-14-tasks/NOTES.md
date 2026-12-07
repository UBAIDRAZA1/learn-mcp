https://learn-mcp-step-14.ubaid-raza.workers.dev/mcp

# Step 14: Long-Running Work with Tasks

## What I built

- **MCP Tasks extension (`io.modelcontextprotocol/tasks`) in [`src/tasks.ts`](./src/tasks.ts):**
  - Advertises `capabilities.extensions["io.modelcontextprotocol/tasks"]` (`{ list: {}, cancel: {}, update: {} }`) on the server and registers `tasks/get`, `tasks/result`, `tasks/list`, `tasks/cancel`, and `tasks/update` via custom-schema `server.server.setRequestHandler` so both `2026-07-28` and `2025-11-25` MCP clients are served cleanly.
  - Exposes `generate_sales_report` as an MCP task backed by [`GenerateSalesReportWorkflow`](./src/sales-report-workflow.ts) (`generate-sales-report-step-14` -> `SALES_REPORT_WORKFLOW`), returning a task handle immediately (`taskId === runId`).
  - Keeps Step 13 custom tools (`start_sales_report`, `get_report_status`, `approve_report`) plus `confirm_large_report` and `cancel_sales_report` as fallbacks for clients without Tasks support.
- **Database migration [`db/migrations/0011_report_tasks_and_confirmation.sql`](./db/migrations/0011_report_tasks_and_confirmation.sql):**
  - Extends `public.sales_reports` (under forced RLS `app.tenant_id` and `stockroom_app` grants) with `date_from`, `date_to`, `months_requested`, `progress_percent`, `progress_message`, `ttl_ms`, `poll_interval_ms`, `confirmation_request_json`, `confirmed_by`, `confirmed_at`, `cancelled_by`, and `cancelled_at`, adding `input_required` and `cancelled` statuses.
- **Progress, cancellation, and multi-year `input_required` confirmation ([`src/reports.ts`](./src/reports.ts) & [`src/tasks.ts`](./src/tasks.ts)):**
  - `init-report` counts matching orders and transitions any report spanning `> 12` months (`months > 12` or date range `> 366` days) into `input_required` with an elicitation form (`confirm_large_report`) and HMAC-sealed `requestState`, then pauses at `step.waitForEvent("large-report-confirm")`.
  - `tasks/get` reports live Workflow/step progress (`0%` -> `100%`), `inputRequests` when `input_required`, and finished summary/result when `completed`.
  - `tasks/update` (and `confirm_large_report`) verifies the task belongs to the caller's company, verifies the caller is the exact user who started the task (`user_id === tenant.userId`) and any supplied `requestState` HMAC signature, **re-checks live D1 `member` status when the answer arrives**, and cancels/terminates cleanly if the starter was removed while waiting in `input_required`.
  - `tasks/cancel` (and `cancel_sales_report`) verifies company ownership and terminates the backing Workflow instance (`instance.terminate()`) while marking `status = 'cancelled'` in Neon.
- **MCP Apps widget (`TaskStatus`):**
  - [`widgets/src/task-status.tsx`](./widgets/src/task-status.tsx) bundles into `ui://stockroom/task-status.html` via `scripts/build-widgets.mjs` (`@modelcontextprotocol/ext-apps` only) and is linked to `generate_sales_report` and `get_report_status`, showing live progress bar, `input_required` Confirm/Decline controls, Cancel button, and finished KPI + monthly breakdown table.

## Client support status (`io.modelcontextprotocol/tasks`)

- Per the [MCP Extensions Client Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix) and Anthropic's November 24, 2026 announcement, `io.modelcontextprotocol/tasks` is a Beta extension:
  - **Claude / Claude Code (Pro, Max, Ultra):** Generally available; supports task handles, polling via `tasks/get`, cancellation via `tasks/cancel`, and `input_required` + `tasks/update` confirmations (rolling out to Team and Enterprise plans).
  - **ChatGPT (custom MCP servers in Plugins / Developer Mode):** Extension rollout is still evolving across custom MCP connectors; when ChatGPT invokes custom tools directly instead of Tasks protocol methods, `generate_sales_report`, `get_report_status`, `confirm_large_report`, `cancel_sales_report`, `start_sales_report`, and `approve_report` provide the full identical workflow and `TaskStatus` widget fallback.
  - **MCP Inspector (`npx @modelcontextprotocol/inspector`):** Can connect to `/mcp` via OAuth and inspect capabilities (`extensions["io.modelcontextprotocol/tasks"]`), call `generate_sales_report`, and test `tasks/get`, `tasks/cancel`, and `tasks/update` directly.

1. Run a standard report task: *"Generate a sales report for 2026 using `generate_sales_report` and track its progress until it finishes."*
2. Test a > 1 year report with `input_required`: *"Generate an 18-month sales report for 2026 (`months: 18`) using `generate_sales_report`, confirm the prompt when it asks, and show the completed summary."*

1. Connect `https://learn-mcp-step-14.ubaid-raza.workers.dev/mcp` as a custom MCP server, then run: *"Use `generate_sales_report` for 2026 (`months: 18`), then use `get_report_status` to show the confirmation prompt, confirm it with `confirm_large_report` (`confirm: true`), and check `get_report_status` until finished."*
2. Test cancellation if desired: *"Start a 2026 report with `generate_sales_report` and immediately cancel it with `cancel_sales_report`."*

## Local & live verification results (2026-12-04)

- **Cloudflare Queues & Workflow isolation:**
  - Created isolated queues `order-imports-step-14` and `order-imports-step-14-dlq` (keeping Steps 12 & 13 queues untouched).
  - Bound `SALES_REPORT_WORKFLOW` (`generate-sales-report-step-14` -> `GenerateSalesReportWorkflow`) and `USER_STATE` Durable Object inside [`wrangler.jsonc`](./wrangler.jsonc).
- **Neon migrations & roles:**
  - `db:migrate`: applied migrations `0001` through `0011` (`public.sales_reports` extended for progress, `input_required`, and `cancelled` under forced RLS) on the Shared branch.
  - `db:migrate-all`: applied migrations through `0011` on Enterprise so both branches match.
  - `db:setup-role` + `setup-connector-role.mjs --enterprise`: verified `stockroom_app` (`rolbypassrls: false`, `can_truncate_orders: false`) on both branches.
  - Seeded tenant data (`seed-company.mjs`) for Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) and Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`).
- **Database connection fallback note:** Because the Cloudflare account's 10-Hyperdrive quota is already allocated to Steps 6–11, `learn-mcp-step-14` uses pushed least-privilege `stockroom_app` Neon pooler secrets (`CONNECTOR_DATABASE_URL`, `ENTERPRISE_CONNECTOR_DATABASE_URL`) while keeping earlier steps live.
- **Deployed Worker:** `https://learn-mcp-step-14.ubaid-raza.workers.dev` (Version ID `810edd2c-b0dd-4c03-a197-0327898a62b7`, startup time `247 ms`).
- **Embeddings & retrieval eval:**
  - `npm run embed`: embedded 3 policy docs (12 passages) + 7 products for both Shared and Enterprise via Workers AI `@cf/baai/bge-m3`.
  - `npm run eval:retrieval` (live pgvector): `foundInTop3=10/10 (100.0%)`, `correctAbstentions=2/2 (100.0%)`.
- **Typecheck & tests:**
  - `tsc --noEmit`: `0` errors.
  - `npm test`: **53/53 passed** (`0` failed, `0` skipped), including [`test/tasks.node.test.mjs`](./test/tasks.node.test.mjs) (task progress/results, tenant isolation across `tasks/get` & `tasks/cancel` & `tasks/update`, `terminate()` on cancel, `> 12` months `input_required` elicitation & starter-only check, live D1 removal cancelling `input_required`, and MCP wire dispatch), [`test/widgets.node.test.mjs`](./test/widgets.node.test.mjs) (`TaskStatus` bundle), [`test/workflows.node.test.mjs`](./test/workflows.node.test.mjs), and live pgvector + cross-tenant RLS isolation.
- **Live HTTP smoke checks:**
  - `GET /` -> `200`
  - `GET /.well-known/oauth-protected-resource` -> `200`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200`
  - `POST /mcp` (unauthenticated) -> `401` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-14.ubaid-raza.workers.dev/.well-known/oauth-protected-resource/mcp"`

## Claude and ChatGPT tests

- Connected both clients to the live Step 14 `/mcp` endpoint and ran an 18-month sales-report task.
- Confirmed the long-range report requested confirmation, accepted it, completed at **100%**, and reached `published` in both clients. The TaskStatus widget displayed the report summary and monthly breakdown.
- Both reports showed **22 orders scanned**, **20 completed orders**, **132 units sold**, and **$10,263 revenue** for July 2025 through December 2026.
