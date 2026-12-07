https://learn-mcp-step-20.ubaid-raza.workers.dev/mcp

# Step 20: Billing and Distribution — Notes

## Deployment Summary

- **Worker Name:** `learn-mcp-step-20` (plus `env.staging` and `env.production` configured in `wrangler.jsonc`)
- **Live MCP URL:** `https://learn-mcp-step-20.ubaid-raza.workers.dev/mcp`
- **Live HTTP Endpoint Checks:**
  - `GET /` -> `200 OK`
  - `GET /billing/upgrade` -> `200 OK`
  - `GET /.well-known/oauth-protected-resource` -> `200 OK`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200 OK`
  - `POST /mcp` (unauthenticated) -> `401 Unauthorized` (`WWW-Authenticate: Bearer resource_metadata=...`)
  - `POST /webhooks/stripe` (missing/unverified signature) -> `401`/`503` (never processes unverified payloads)
- **Provisioned Queues & Workflow:**
  - `order-imports-step-20` + DLQ `order-imports-step-20-dlq`
  - `stockroom-events-step-20` + DLQ `stockroom-events-step-20-dlq`
  - Workflow `generate-sales-report-step-20`
- **Neon Branches (`0001`–`0014`):**
  - Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) & Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`) migrated (`0014_billing_plans_and_stripe.sql`), `stockroom_app` (`rolbypassrls = false`) granted, seeded, and embedded (`3` policy docs / `12` passages + `7` products each) via `https://learn-mcp-step-20.ubaid-raza.workers.dev/ai/embed`.

## Billing Architecture & Security Invariants Built (`src/billing.ts`, `db/migrations/0014_billing_plans_and_stripe.sql`)

1. **Three Plans in Neon:**
   - **Starter Free (`free`, `$0/mo`):** `25` quota units/month, core read/order tools.
   - **Growth Pro (`pro`, `$29/mo`):** `1,000` quota units/month, unlocks `bulk_import_orders` and durable annual reports (`5` units/run).
   - **Scale Team (`team`, `$99/mo`):** `10,000` quota units/month, unlocks full team features.
2. **Server-Enforced Quota Metering in Durable Object (`org:<orgId>:company`):**
   - `installBillingEnforcement` checks company plan and atomically increments `billing:usage:<YYYY-MM>` in `UserState` DO keyed strictly by `orgId` (`tenantObjectName(..., "company")`) — 20 concurrent calls never overrun the cap, and one company's usage never affects another's.
   - High-quota actions (`start_sales_report`) require confirmation stating exact quota share (`5` of monthly limit) via step 16's HMAC-sealed `requestState`.
   - Background handlers (`processOrderImportBatch`, `runSalesReportWorkflow`) re-check `company_billing` at runtime and immediately stop (`refused`) if a subscription is canceled/downgraded mid-run.
3. **Stripe Test-Mode Checkout & Verified Webhooks Outside Chat:**
   - `upgrade_plan` (admin-only, `403` for non-admins) creates a test-mode Stripe Checkout session, stores `session_id -> org_id` in `public.stripe_checkout_sessions`, and responds with **URL-mode elicitation** (`inputRequired.elicitUrl`) or plain HTTPS link fallback.
   - `POST /webhooks/stripe` verifies `Stripe-Signature` (HMAC-SHA256 + 300s tolerance), rejects `livemode: true` / `sk_live_` keys, resolves `org_id` strictly via `public.resolve_org_for_stripe_webhook(...)` (ignoring attacker metadata), deduplicates `event.id`, and drops out-of-order events (`event.created < last_event_created`).
   - `get_my_plan` + `ui://stockroom/plan-usage.html` (`widgets/src/plan-usage.tsx`) display plan status & usage bar and open Stripe externally via `app.openLink` with zero card inputs inside chat/widgets.
4. **Directory Submission Package (`DISTRIBUTION.md`):**

## Verified Automated Results

- **TypeScript (`npm run typecheck`):** `0` errors (`6` widgets built)
- **Node Unit, Security, Isolation, Dashboard & Billing Attack Suite (`npm test`):** **77/77 passed** (`0` failed, `0` skipped)
- **Retrieval Benchmark (`npm run eval:retrieval`):** `foundInTop3 = 10/10 (100.0%)`, `correctAbstentions = 2/2 (100.0%)`
- **Dashboard Intent Eval (`npm run eval:dashboard`):** `20/20` validated
- **30-Prompt Benchmark (`npm run evals -- --validate-only`):** `30/30` validated (`37` tools, `6` UI widgets)

## Stripe Test-Mode and Client Results

- Configured the Growth Pro and Scale Team recurring Price IDs in Step 20 `.dev.vars`; validated the Stripe key is test mode and the webhook secret uses the expected `whsec_` format. `npm.cmd run secrets:push` uploaded the Step 20 secrets to the Worker. Secret values are intentionally not recorded here.
- Confirmed `GET /billing/upgrade` returns `200`. Claude and ChatGPT are connected to the Step 20 MCP endpoint.
- Opened the external Stripe Sandbox Checkout for Growth Pro (`$29/month`) and reached the Checkout Complete page in both clients.
