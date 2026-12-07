# Security Threat Model — Stockroom Inventory (`step-21-capstone-mcp-app`)

## 1. Protected Assets & Trust Boundaries

- **Assets:** Neon multi-tenant inventory tables (`inv_*` under forced RLS), D1 auth/membership tables, per-user Purchase Order drafts (`InventoryState` DO), `Workflow` approval runs, supplier policy passages (`pgvector`), and signing secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `MIGRATION_SECRET`).
- **Trust Boundary:** The Cloudflare Worker + Postgres RLS boundary is authoritative. Prompts, model selections, widget buttons, and database text notes (`supplier_note`, `po_note`, `stock_movement.note`) are all untrusted until verified on the server.

## 2. Top Threats & Controls

| ID | Risk | Server Control | Verification Test |
| --- | --- | --- | --- |
| **R1** | **Cross-tenant data access** (guessed `poId`, `productId`, or company IDs) | Company context comes from the verified token and current D1 membership; business tables use forced Neon RLS; Durable Object names include company and user IDs | `npm test` checks tenant routing; `npm run test:db` verifies forced RLS and isolation on both configured Neon databases |
| **R2** | **Token audience / issuer confusion or passthrough** | Token claims require matching issuer, audience, subject and expiry; the raw bearer token is not passed into MCP context | `test/security.node.test.mjs` |
| **R3** | **Prompt injection in supplier or PO notes** | Business notes are sanitized and identified as untrusted reference data; widget content is rendered as text | No dedicated adversarial injection test yet; verify with hostile sample notes before release |
| **R4** | **Unauthorized destructive action** | Scope and role checks plus HMAC confirmation tokens bound to company, user, tool, arguments and expiry; elicitation has a two-call fallback | `test/security.node.test.mjs` covers scope checks and token binding; full client confirmation flow remains to be tested |
| **R5** | **Stale authority on waiting PO approvals** | Workflow re-checks current membership and admin role before advancing an approval | Workflow removal/demotion scenario still needs an end-to-end test |
| **R6** | **Secret leakage in logs or tool errors** | `redactSecrets` removes connection strings, JWTs, bearer tokens and configured secrets | `test/security.node.test.mjs` covers redaction; production log review remains pending |

`npm run test:db` creates uniquely named temporary rows and removes them after checking. It requires the shared connector URL and also checks the enterprise database when configured.

## 3. Secret Rotation Runbook

Rotate `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `MIGRATION_SECRET`, and `CONNECTOR_ROLE_PASSWORD` quarterly or on suspected compromise via `wrangler secret put` (`npm run secrets:push`) and `npm run db:setup-role`.
