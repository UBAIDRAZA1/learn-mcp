# Security Hardening & Threat Model (`learn-mcp-step-16`)

This document captures the threat model, architectural controls, secret rotation procedures, and verification tests for Stockroom's remote MCP server (`learn-mcp-step-16`).

---

## 1. System Scope & Protected Assets

| Asset | Store / Runtime | Sensitivity | Primary Guard |
| --- | --- | --- | --- |
| Tenant business records (`orders`, `customers`, `products`, `sales_reports`, `audit_logs`) | Neon Postgres (Shared + Enterprise) | High | Verified `org_id` + PostgreSQL Forced RLS (`app.tenant_id`) + `stockroom_app` (`NOBYPASSRLS`) |
| Semantic policy passages & embeddings | Neon `pgvector` + Workers AI | High | Forced RLS on `policy_documents`/`policy_passages` + threshold abstention |
| Identity, OAuth sessions, org memberships & roles | Cloudflare D1 (Better Auth) | Critical | Per-request D1 re-lookup of `member` & `role` in `resolveTenantContext` |
| Per-user state (`draft`, write quota, event inbox, dedup keys) | Cloudflare Durable Object (`UserState`) | Medium | Server-derived DO ID `org:<orgId>:user:<userId>` |
| Async jobs (`ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`, `SALES_REPORT_WORKFLOW`) | Cloudflare Queues & Workflows | High | Sealed `TenantEnvelope` + live D1 authority re-check before consequential writes |
| Cryptographic keys (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `MIGRATION_SECRET`, Neon connector URLs) | Wrangler Secrets / `.dev.vars` | Critical | Secret injection only via `wrangler secret put`; redaction in errors/logs |

---

## 2. Attackers & Entry Points

- **External unauthenticated callers:** Hitting `/mcp`, `/auth/migrate`, `/ai/embed`, `/sign-in`, or `/consent`.
- **Token replay / confused-deputy callers:** Presenting a JWT issued by another authorization server, intended for another audience (`aud`), expired, or lacking required scopes.
- **Malicious or compromised insider within Company A:** Trying to access Company B IDs (`orderId`, `taskId`, `importId`, `eventId`, URI templates), escalate `member` -> `admin`, replay a confirmation across users/companies, or abuse cost/rate limits.
- **Untrusted content sources (Prompt Injection / XSS):** Malicious instructions embedded inside order notes, customer names, CSV import rows, policy markdown, company playbooks, or domain event payloads trying to trick the LLM into writing/cancelling records or executing HTML in MCP App widgets.

---

## 3. Ranked Top Risks, Mitigations & Proving Tests

| Rank | Risk | Mitigation & Code Controls | Proving Test (`test/*.node.test.mjs`) |
| --- | --- | --- | --- |
| **R1 (Critical)** | **Cross-tenant data, task, event, or key access** via guessed IDs, tool arguments, shared caches, or `WHERE` omissions. | `orgId` and `userId` are derived strictly from verified JWT claims (`resolveTenantContext`); zero tool schemas accept `orgId`/`userId`; Postgres forces RLS via `stockroom_app` (`NOBYPASSRLS`) and `set_config`; KV & DO keys use `org:<orgId>:...`; private skill responses carry `cacheScope: "private"`. | `tests/tenancy/*`, `test/tasks.node.test.mjs`, `test/events.node.test.mjs`, `test/security.node.test.mjs` |
| **R2 (Critical)** | **Token audience/issuer confusion, expired token acceptance, over-scoped tools, or downstream token passthrough.** | `requireMcpAuth` validates cryptographic signature, `issuer`, `audience` (`mcpResource`), and `exp`; [`verifyAccessTokenClaims`](./src/security.ts) applies fail-closed defense-in-depth checks; every tool declares a least-privilege scope (`mcp:read` vs `mcp:write`) and returns HTTP `403 insufficient_scope`; raw user tokens are never forwarded to Neon, KV, DOs, Workers AI, or webhooks. | `test/security.node.test.mjs` (`token verification rejects wrong audience, wrong issuer, expired tokens, and insufficient scopes`) |
| **R3 (High)** | **Destructive or irreversible tool execution without explicit human confirmation**, or replaying/tampering `requestState`. | Destructive/bulk tools (`cancel_order`, `clear_draft`, `remove_member`, `cancel_sales_report`, `bulk_import_orders`) require elicitation form confirmation (`inputRequired`) when client supports elicitation, or two-call sealed `confirmationToken` fallback otherwise. State is HMAC-SHA256 signed with `REQUEST_STATE_SECRET` (`createRequestStateCodec` + bound confirmation tokens) and tied to `(orgId, userId, toolName, argsDigest, ttl <= 300s)`. | `test/security.node.test.mjs` (`destructive confirmation requires exact typed value and refuses tampered, expired, changed-arg, or cross-tenant/cross-user replay`) |
| **R4 (High)** | **Stale authority in async background work** (user removed or demoted after starting a Queue, Workflow, Task, or Event subscription). | Every Queue message, Workflow run, and Event carries `TenantEnvelope`. Handlers re-query live D1 `member` and `role` immediately before writes, report publication, `input_required` resume, or event delivery. | `test/queues.node.test.mjs`, `test/workflows.node.test.mjs`, `test/tasks.node.test.mjs`, `test/events.node.test.mjs` |
| **R5 (High)** | **Prompt injection & widget XSS** through customer names, order notes, CSV imports, events, or playbook text. | [`sanitizeUntrustedText` / `wrapUntrustedRecord`](./src/security.ts) strip control characters, break out fences, wrap untrusted text with explicit `[UNTRUSTED_DATA]` markers instructing models never to treat record fields as commands, and React widgets render all values strictly via escaped JSX text nodes (`0` `dangerouslySetInnerHTML` calls). Tools return read outputs only; injected instructions in an `orderNote` cannot trigger writes. | `test/security.node.test.mjs` (`prompt injection in an order note stays labeled as untrusted data and causes zero side-effect writes`), `test/widgets.node.test.mjs` |
| **R6 (Medium)** | **Oversized payloads & automated abuse / cost exhaustion.** | Tight Zod schemas (`max` lengths, regexes, bounded `limit` `1..50`, bounded CSV `<= 500` rows), per-user Durable Object fixed-window rate limiting (`20` writes/min) across write/mutation/admin/destructive tools, and bounded workflow pagination (`MAX_REPORT_PAGES = 50`). | `test/user-state.node.test.mjs`, `test/security.node.test.mjs` |
| **R7 (Medium)** | **Secret leakage & missing forensic audit trail.** | `.dev.vars` gitignored; errors pass through [`redactSecrets`](./src/security.ts) and [`sanitizeToolFailure`](./src/index.ts); all MCP tool invocations record non-sensitive audit events (`orgId`, `userId`, `toolName`, `outcome`, `requestId`) into RLS-protected `public.audit_logs` and structured Worker logs. | `test/security.node.test.mjs` (`redactSecrets strips credentials and audit logs record outcomes without secrets or PII`) |

---

## 4. Secret Inventory & Rotation Runbook

1. **`BETTER_AUTH_SECRET`** (OAuth signing & session HMAC)
   - Rotate: generate new 32+ byte random string, update via `npx wrangler secret put BETTER_AUTH_SECRET`, and re-deploy. Existing sessions/tokens invalidate cleanly on next check.
2. **`REQUEST_STATE_SECRET`** (HMAC key for `requestState` and two-call destructive confirmation tokens)
   - Rotate: generate new 32+ byte random string (`openssl rand -base64 32`), push via `npx wrangler secret put REQUEST_STATE_SECRET`. Outstanding pending confirmations (< 5 min TTL) expire and prompt the user once more.
3. **`MIGRATION_SECRET`** (Authorizes `/auth/migrate` and `/ai/embed`)
   - Rotate: replace value in Cloudflare secret store and local `.dev.vars` simultaneously before running migration/embed scripts.
4. **`CONNECTOR_DATABASE_URL` & `ENTERPRISE_CONNECTOR_DATABASE_URL`** (`stockroom_app` `NOBYPASSRLS` Postgres passwords)
   - Rotate: run `npm run db:setup-role` (with `--enterprise` for enterprise), push updated URLs via `npm run secrets:push`, then drop/overwrite the old role password.
