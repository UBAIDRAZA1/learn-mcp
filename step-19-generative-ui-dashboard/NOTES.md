https://learn-mcp-step-19.ubaid-raza.workers.dev/mcp

# Step 19: Generative UI: An Intent-Driven Sales Dashboard — Notes

## Deployment Summary

- **Worker Name:** `learn-mcp-step-19`
- **Live MCP URL:** `https://learn-mcp-step-19.ubaid-raza.workers.dev/mcp`
- **Live HTTP Endpoint Checks:**
  - `GET /` -> `200 OK`
  - `GET /.well-known/oauth-protected-resource` -> `200 OK`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200 OK`
  - `POST /mcp` (unauthenticated) -> `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata=...`
- **Provisioned Queues & Workflow:**
  - `order-imports-step-19` + DLQ `order-imports-step-19-dlq`
  - `stockroom-events-step-19` + DLQ `stockroom-events-step-19-dlq`
  - Workflow `generate-sales-report-step-19`
- **Neon Branches:**
  - Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) & Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`) migrated (`0001`–`0013`), `stockroom_app` (`rolbypassrls = false`) configured, seeded (`8` customers, `7` products, `22` orders), and embedded (`3` policy docs / `12` passages + `7` products) via `https://learn-mcp-step-19.ubaid-raza.workers.dev/ai/embed`.

## Architecture & Composable Generative UI Library

1. **5 Self-Contained React MCP App Widgets (`widgets/src/`, `ui://stockroom/*.html`):**
   - `ui://stockroom/sales-dashboard.html` (`widgets/src/sales-dashboard.tsx`) — New **Intent-Driven Executive Dashboard** combining KPI cards (`KpiStrip`), monthly revenue trend + next-month run-rate projection, top customers, recent orders flow, live user draft snapshot (Durable Object), and one-click intent switching (`executive_overview`, `quarterly_forecast`, `customer_pulse`, `operations_health`).
   - `ui://stockroom/sales-chart.html` (`widgets/src/sales-chart.tsx`) — Single-dimension interactive bar chart sharing `widgets/src/kpi-strip.tsx`.
   - `ui://stockroom/orders-table.html` (`widgets/src/orders-table.tsx`) — Paginated order explorer.
   - `ui://stockroom/order-form.html` (`widgets/src/order-form.tsx`) — Validated wholesale order form.
   - `ui://stockroom/task-status.html` (`widgets/src/task-status.tsx`) — Durable Workflow & MCP Task progress tracker.
2. **Intent Mapping (`get_sales_dashboard` + `monthly-sales-review` skill):**
   - `get_sales_dashboard` aggregates company-scoped Neon queries (`getSalesDashboardData`), KV company currency/alert settings (`getCompanySettings`), and per-user Durable Object draft state (`userState.getDraft()`) without ever exposing or accepting `orgId`/`userId` inputs.
   - `skills/monthly-sales-review/SKILL.md` (`v2.0.0`) instructs models on how to map plain-language business questions directly to the matching widget.
3. **20-Prompt Intent Eval (`evals/dashboard-20.json`, `scripts/eval-dashboard.mjs`):**
   - Covers `20` natural-language sales manager and operations prompts across all `5` widgets, semantic search, draft management, confirmations, and audit logs.

## Retrospective: Where Generative UI Helps vs. Where Fixed UI Is Better

- **Where Generative UI Helps Most:**
  - Open-ended executive and manager questions (*"How did we do last quarter and who drove revenue?"*, *"Give me today's operations pulse"*) where the right combination of KPIs, trend bars, top accounts, and exception orders depends dynamically on user intent rather than a rigid menu hierarchy.
  - Cross-tool workflows (inspecting a chart -> drilling into an order -> filing a draft or kicking off an annual report) inside a single conversation.
- **Where a Fixed UI Is Better:**
  - High-frequency, repetitive structured data entry (like multi-line wholesale PO entry -> `order-form.html` or bulk CSV import) and irreversible approval/confirmation dialogs (strict form elicitation + HMAC-sealed `requestState`) where predictability, strict field validation, and zero ambiguity beat flexible screen composition.

## Verified Automated Results

- **TypeScript (`npm run typecheck`):** `0` errors (`5` widgets built)
- **Node Unit, Security, Isolation & Dashboard Suite (`npm test`):** **72/72 passed** (`0` failed, `0` skipped)
- **Retrieval Benchmark (`npm run eval:retrieval`):** `foundInTop3 = 10/10 (100.0%)`, `correctAbstentions = 2/2 (100.0%)`
- **Dashboard Intent Eval (`npm run eval:dashboard`):** `20/20` validated against `35` tools & `5` UI widgets (`evals/dashboard-results.json`)
- **Step 17 Benchmark (`npm run evals -- --validate-only`):** `30/30` validated (`evals/results.json`)

## Claude and ChatGPT verification

- Connected both clients to the live Step 19 `/mcp` endpoint and asked for an executive sales dashboard. Both rendered the intent-driven dashboard with KPIs, revenue trend, top customers, recent orders, and forecast.
- The Q3 2026 dashboard showed **$3,151 revenue**, **5 completed orders**, **36 units sold**, and a next-month projection of about **$1,050**. Claude also rendered the paginated recent-orders table.
