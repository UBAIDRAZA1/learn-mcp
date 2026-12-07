# Tenancy Architecture Decision Record (`TENANCY.md`)

## 1. Isolation models compared

Stockroom serves two customer segments from one MCP server deployment: many small distributors on a self-serve plan, and enterprise retailers that contractually require dedicated data isolation and independent compliance boundaries.

| Criterion | Shared schema + forced RLS (Pool) | Schema per tenant (Bridge) | Dedicated Neon database / project (Silo) |
| --- | --- | --- | --- |
| **Data isolation** | Strong logical isolation: every row has `org_id`, composite keys include `org_id`, and Postgres `FORCE ROW LEVEL SECURITY` (`app.tenant_id` per transaction) blocks cross-tenant reads/writes. | Schema-level separation inside one Postgres cluster; still shares connection pool, CPU, WAL, and superuser blast radius. | Physical database / Neon branch or project isolation; zero shared tables, independent storage, and separate Hyperdrive pool. |
| **Cost** | Lowest: pennies per small tenant; scales to thousands of companies in one database. | Moderate: grows with schema count (`N` tables × `T` tenants) and catalog bloat in `pg_class`. | Highest: one Hyperdrive config and dedicated Neon compute/storage per enterprise tenant. |
| **Migrations** | Applied once per migration file across the shared pool. | Must loop over every tenant schema (`T` times) and keep schema versions synchronized. | Applied by `db:migrate-all` across the shared database and each dedicated enterprise database. |
| **Noisy neighbours** | Shared CPU/IOPS; mitigated with pagination, per-company limits, and moving heavy tenants to Silo. | Shared CPU/IOPS in the same Postgres instance. | Fully isolated compute and connection pool for enterprise tenants. |
| **Backups & restore** | Point-in-time recovery applies to all shared tenants together; per-tenant export requires `org_id` filter. | Logical dump/restore per schema is slow when schemas share tablespaces. | Independent Neon branch/backup/restore per enterprise tenant. |
| **Compliance & sign-in** | Meets standard SaaS isolation; single OAuth/SSO server with organization membership checks. | Harder to justify to auditors demanding physical DB separation. | Satisfies enterprise data-residency/audit requirements and pairs cleanly with per-company OIDC SSO. |

## 2. Decision for Stockroom

1. **Default (`shared` tier):** Shared Neon Postgres schema with `org_id` in every primary/unique/foreign key and **forced Row-Level Security** (`app.tenant_id` set per transaction via `set_config('app.tenant_id', $1, true)`). All self-serve distributors land here through the shared `HYPERDRIVE` binding.
2. **Enterprise (`enterprise` tier):** Dedicated Neon database behind its own Hyperdrive binding (`ENTERPRISE_HYPERDRIVE`), running the exact same numbered migrations (`0001`–`0006`) and still wrapped in `forTenant` so RLS remains active as defense-in-depth.
3. **Why not schema-per-tenant:** Schema-per-tenant adds migration/catalog complexity without giving physical isolation or dedicated Hyperdrive pools; using `shared` + `enterprise` avoids the awkward middle ground.

## 3. Every surface that touches company data

| Surface | How tenant context reaches it | Isolation guarantee |
| --- | --- | --- |
| **OAuth & identity (`resolveTenantContext`)** | Verified Better Auth JWT `sub` + `org_id` -> live D1 lookup against `member`, `user`, and `tenants`. | Re-checks membership and role on **every** request; removed members and demoted admins lose access immediately. No tool accepts `org_id` or `user_id`. |
| **Sales tools & resources (`describe_schema`, `list_orders`, `get_sales_summary`, `create_order`, `answer_business_question`, `compare_designs`, `order://{orderId}`)** | `forTenant` routed by `createTenantRouter(env)` using `ctx.tier` / `ctx.databaseBinding`. | Tool code has zero knowledge of tier/binding; every query runs inside a transaction with `app.tenant_id` set and composite `(org_id, ...)` keys. |
| **Company settings (`get_company_settings`, `update_company_settings`)** | Neon `public.company_settings` (RLS) + Workers KV `SETTINGS_KV` keyed by `tenantKey(ctx, "settings")`. | KV key starts with `org:<orgId>:settings`; updates invalidate only that company's key; updates require `admin` role. |
| **Company & member tools (`list_my_companies`, `list_company_members`, `invite_member`, `remove_member`)** | Scoped strictly to `ctx.userId` / `ctx.orgId` in D1; admin mutations require `ctx.role === "admin"`. | No tool switches the active company; users reconnect to switch organizations. |
| **Future stateful/async primitives (`src/tenant.ts`)** | `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx, ...)`, `createTenantEnvelope(ctx, requestId)`. | Standardized `org:<orgId>:...` prefixes and `{ orgId, userId, requestId }` envelopes for Durable Objects, Queues, Workflows, Tasks, and Events. |
| **Logs & errors (`sanitizeToolFailure`)** | Logs include only opaque `requestId` / error codes; never row payloads or connection strings. | Cross-tenant and missing IDs return identical `"not found"` errors. |

## 4. Per-company Single Sign-On (SSO) notes

- Step 4 introduced Better Auth's organization plugin for email/password sign-in and personal workspaces.
- For enterprise clients requiring their own identity provider, Better Auth's `@better-auth/sso` plugin registers an OIDC provider linked to a specific `organizationId` (e.g., `domain: "retailer.example"` -> `organizationId`). Staff signing in via OIDC are provisioned into that company with the `member` role.
- When a user belongs to **two companies**, `list_my_companies` lists both memberships and tells the user to reconnect their MCP client and pick the target company during OAuth authorization; tokens never switch companies mid-session.

## 5. Cross-tenant test results

Verified with `npm.cmd test` (`node --experimental-strip-types --test test/*.node.test.mjs tests/tenancy/*.node.test.mjs`):

- **21 passed, 0 failed, 0 skipped** (`2.63s` total).
- Verified shared-tier (`HYPERDRIVE` + `stockroom_app` with `NOBYPASSRLS`) and enterprise-tier (`ENTERPRISE_HYPERDRIVE` dedicated Neon database + `stockroom_app`) isolation even with `WHERE` clauses omitted.
- Verified immediate lockout on member removal, immediate privilege drop on admin demotion, KV key isolation (`org:<orgId>:settings`), refusal of unauthorized org switching, guessed `order://{orderId}` resource URIs, and schema audit confirming zero tools accept `org_id` or `user_id`.
