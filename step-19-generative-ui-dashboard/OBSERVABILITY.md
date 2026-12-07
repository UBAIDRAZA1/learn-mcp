# Observability Runbook (`step-17-testing-and-observability`)

This guide explains how Stockroom's MCP server logs tool calls, traces database/queue/workflow work, exposes metrics on Cloudflare Workers, and protects secrets/PII from leaking into telemetry.

## 1. Where Telemetry Is Configured

- **`wrangler.jsonc` (`observability`):**
  - `logs.enabled: true`, `logs.invocation_logs: true`, `logs.persist: true`
  - `traces.enabled: true`, `traces.persist: true`, `head_sampling_rate: 1`
  - `redact_query_string: true` (strips OAuth query params from recorded URLs)
- **`src/observability.ts`:**
  - `installToolObservability(...)` wraps every MCP tool registered on `McpServer` at module/server setup.
  - `runWithSpan(...)` wraps Neon database transactions (`db.transaction`), Cloudflare Queue sends/batches (`queue.consume`), and Cloudflare Workflow execution (`workflow.run`).

## 2. Structured Log & Span Schemas

### Tool Call Log (`event: "mcp.tool.call"`)
Every MCP tool invocation emits one JSON object on stdout (success) or stderr (error):

```json
{
  "timestamp": "2026-12-04T20:40:00.000Z",
  "event": "mcp.tool.call",
  "requestId": "req-9b1deb4d",
  "tool": "create_order",
  "orgId": "org-acme",
  "userId": "user-12",
  "role": "member",
  "tier": "shared",
  "durationMs": 48,
  "result": "ok"
}
```

On failure, `result` is `"error"` and includes `errorType` (for example `InsufficientScopeError`, `RecoverableToolError`, or `ToolReturnedError`) plus a secret-redacted `errorMessage`.

### Custom Span Log (`event: "trace.span"`)
Key downstream hops emit timing spans:

- `db.transaction` (`src/db.ts`) — attributes: `tenantTier` (`shared` | `enterprise`), `dbOperation: "rls_tx"`
- `queue.consume.imports` (`src/index.ts`) — attributes: `queue`, `messageCount`
- `queue.consume.events` (`src/index.ts`) — attributes: `queue`, `messageCount`
- `workflow.sales_report` (`src/sales-report-workflow.ts`) — attributes: `reportYear`

## 3. Privacy & Secret Safety Rules

- Telemetry **never** logs `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `MIGRATION_SECRET`, `DATABASE_URL`, `CONNECTOR_DATABASE_URL`, `ENTERPRISE_CONNECTOR_DATABASE_URL`, `Authorization` headers, cookies, customer emails, or full order notes.
- `redactSecrets(...)` strips any matched connection strings, `Bearer` tokens, JWTs, `sk_...` keys, and runtime env secrets before emitting `errorMessage` or span attributes.

## 4. How to Debug When Something Breaks

1. **Client reports "Tool X failed or took too long":**
   - Open Cloudflare Dashboard → **Workers & Pages** → `learn-mcp-step-17` → **Logs**.
   - Filter by `event = "mcp.tool.call"` and `tool = "<tool_name>"` (or `orgId = "<company_id>"` and `result = "error"`).
   - Grab `requestId` and check nearby `event = "trace.span"` entries (`db.transaction`, `queue.consume.*`, `workflow.sales_report`).
2. **Real-time streaming during client tests:**
   ```bash
   npx wrangler tail learn-mcp-step-17 --format json
   ```
3. **Auth / `401` / `403` failures:**
   - Look for HTTP status `401` (missing/expired/wrong-audience token) or `errorType = "InsufficientScopeError"` (`403` due to missing `mcp:write` scope or non-admin role).
4. **Slow queries or queue backlogs:**
   - Check **Metrics & Analytics** in Cloudflare for CPU time spikes, Workers Queue backlog depth (`order-imports-step-17`, `stockroom-events-step-17`), and DLQ count (`*-dlq`).
   - Check Neon Monitoring for branch query latency or connection saturation.
5. **Silent tool selection regressions:**
   - Run `npm run evals` to verify whether a tool description edit changed which tool Claude selects across the 30-prompt Stockroom benchmark.
