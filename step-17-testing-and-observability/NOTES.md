https://learn-mcp-step-17.ubaid-raza.workers.dev/mcp

# Step 17: Testing, Evals and Observability — Notes

## Deployment Summary

- **Worker Name:** `learn-mcp-step-17`
- **Live MCP URL:** `https://learn-mcp-step-17.ubaid-raza.workers.dev/mcp`
- **Cloudflare Version ID:** `35576cb1-fd8f-478d-a39f-3a4cadf633f4`
- **Observability Enabled (`wrangler.jsonc`):**
  - Workers Logs (`logs.enabled: true`, `invocation_logs: true`, `persist: true`, `head_sampling_rate: 1`)
  - Workers Traces (`traces.enabled: true`, `persist: true`, `head_sampling_rate: 1`, `redact_query_string: true`)
- **Live HTTP Endpoint Verification:**
  - `GET /` -> `200 OK`
  - `GET /.well-known/oauth-protected-resource` -> `200 OK`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200 OK`
  - `POST /mcp` (unauthenticated) -> `401 Unauthorized` with `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-17.ubaid-raza.workers.dev/.well-known/oauth-protected-resource/mcp"`
- **Queues & Workflows Provisioned:**
  - `order-imports-step-17` + DLQ `order-imports-step-17-dlq`
  - `stockroom-events-step-17` + DLQ `stockroom-events-step-17-dlq`
  - Workflow `generate-sales-report-step-17`
- **Neon Branches & Seed/Embeddings:**
  - Both Shared (`684287e4-ccc4-4e78-96b1-fd5fa52d73dd`) and Enterprise (`ccee3054-93dc-40d8-9a34-0ef5d028189e`) branches migrated (`0001`–`0013`), `stockroom_app` connector role configured (`rolbypassrls = false`), and `3` policy docs (`12` passages) + `7` products embedded via `https://learn-mcp-step-17.ubaid-raza.workers.dev/ai/embed`.

## What Was Built in Step 17

1. **Structured Logging & Custom Spans (`src/observability.ts`, `OBSERVABILITY.md`):**
   - `installToolObservability` wraps all registered MCP tools (`34` tools) to emit structured JSON (`event: "mcp.tool.call"`, `requestId`, `tool`, `orgId`, `userId`, `role`, `tier`, `durationMs`, `result`, `errorType`).
   - `runWithSpan` wraps Neon transactions (`db.transaction`), Cloudflare Queue consumers (`queue.consume.imports`, `queue.consume.events`), and Cloudflare Workflows (`workflow.sales_report`).
   - Secrets, connection strings, tokens, and PII are stripped via `redactSecrets` before telemetry emission.
   - `OBSERVABILITY.md` documents dashboard queries, log/span schemas, alert triage steps, and live tail commands.
2. **Workers Runtime & Protocol Integration Tests (`vitest.config.ts`, `test/workers.test.ts`, `test/mcp-integration.node.test.mjs`, `test/observability.node.test.mjs`):**
   - `test/workers.test.ts` uses `@cloudflare/vitest-plugin` (`cloudflare:test` `env` & `SELF`) to test real KV company isolation, real Durable Object draft/rate-limit isolation, live D1 `resolveTenantContext` membership revocation, Worker HTTP `401`/`403` security boundaries, and multi-company MCP tool isolation.
   - Note on Windows local `workerd`: `@cloudflare/workerd-windows-64/bin/workerd.exe` requires Microsoft Visual C++ Redistributable (`vcruntime140.dll`, exit `-1073741515` if missing locally); CI (`.github/workflows/step-17-ci.yml` on `ubuntu-latest`) runs `npm run test:workers` natively.
3. **30-Prompt Eval Set & Runner (`evals/prompts.json`, `evals/README.md`, `evals/results.json`, `scripts/run-evals.mjs`):**
   - Contains `30` realistic prompts from `sales_manager` and `sales_staff` personas mapped to expected tools, key arguments, and all `4` React MCP Apps widgets.
   - Supports `--validate-only` offline manifest verification against registered tools/widgets plus automated Claude API MCP connector evaluation (`ANTHROPIC_API_KEY`) and manual client matrix tracking (`claude.ai`, `Claude Desktop`, `ChatGPT`).
4. **Continuous Integration (`.github/workflows/step-17-ci.yml`):**
   - Runs `npm ci`, `npm run typecheck`, `npm test` (including `tests/tenancy/isolation.node.test.mjs`), `npm run test:workers`, and `npm run evals -- --validate-only` on every push or pull request affecting Step 17.

## Verified Results

- **TypeScript (`npm run typecheck`):** `0` errors
- **Node Unit, Security, Observability & Isolation Suite (`npm test`):** **67/67 passed** (`0` failed, `0` skipped)
- **Retrieval Benchmark (`npm run eval:retrieval`):** `foundInTop3 = 10/10 (100.0%)`, `correctAbstentions = 2/2 (100.0%)`
- **Eval Manifest Check (`npm run evals -- --validate-only`):** `30/30` prompts validated against `34` tools & `4` widgets (`evals/results.json`)

## Claude and ChatGPT verification

- Both clients are connected to the live Step 17 `/mcp` endpoint and successfully called `list_orders`; each displayed the 10 most recent orders in the interactive table.
- The committed eval output is `validate-only`: all **30/30** prompts validate against **34 tools** and **4 widgets**, but `claudeApiRun` is skipped in that mode. This is a manifest check, not a live 30-prompt Claude API evaluation.
