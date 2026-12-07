https://learn-mcp-step-11.ubaid-raza.workers.dev/mcp

# Step 11: Per-User State with Durable Objects

## What I built

- `UserState` Durable Object class ([`src/user-state-do.ts`](./src/user-state-do.ts) + [`src/user-state.ts`](./src/user-state.ts)) exported from [`src/index.ts`](./src/index.ts) and bound as `USER_STATE` (`new_sqlite_classes: ["UserState"]`) in [`wrangler.jsonc`](./wrangler.jsonc).
- `/mcp` stays completely stateless (`createMcpHandler`); Durable Objects hold per-user application state routed strictly by `tenantObjectName(tenant)` (`org:<orgId>:user:<userId>`), never accepting `org_id` or `user_id` from tool inputs.
- **Draft order workflow tools:** `add_to_draft`, `view_draft`, `clear_draft`, and `submit_draft`.
  - `add_to_draft` validates `customerId` and `productId` against Neon under forced RLS, persists lines in `UserState`, and schedules a 24-hour cleanup alarm.
  - `submit_draft` writes to Neon via `createOrder` and clears the Durable Object draft only after the Neon transaction succeeds.
- **Per-user rate limit (`20` write-tool calls / minute):** Enforced at the start of every write tool (`add_policy_document`, `create_order`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_to_draft`, `clear_draft`, `submit_draft`) via `UserState`, returning a clear `RecoverableToolError` with exact `Try again in X second(s)` guidance.
- **24-hour alarm cleanup:** Automatically removes stale drafts when no requests arrive for 24 hours.

## Testing prompts (Claude & ChatGPT)

1. **Multi-turn draft order:**
   - Message 1: *"Check my current draft order with `view_draft`, then list our customers and products so I can start an order."*
   - Message 2: *"Use `add_to_draft` to set customer `CUST-01` and add quantity `2` of `SKU-POS-01`."*
   - Message 3: *"Add quantity `1` of `SKU-CLD-01` to the draft, then call `view_draft` to show the combined total before submitting."*
   - Message 4: *"Submit my draft order with `submit_draft`, then confirm with `view_draft` that the draft is now cleared."*
2. **Trigger rate limit (20 write calls / minute):**
   - *"Call `add_to_draft` 21 times in quick succession with quantity `1` of `SKU-PKG-01` to verify the per-minute write rate limit stops the 21st call."*

## Cloudflare Dashboard (Durable Objects)

- **Workers & Pages -> `learn-mcp-step-11` -> Durable Objects -> `UserState`** shows active instances named cleanly by `org:<orgId>:user:<userId>`, storage size, and scheduled alarms.

## Local & live verification results (2026-12-04)

- `npm.cmd run db:migrate` & `node scripts/migrate-all-tenants.mjs`: applied migrations `0001` through `0008` on shared and enterprise Neon branches.
- `npm.cmd run db:setup-role` & `--enterprise`: configured `stockroom_app` (`NOBYPASSRLS`) and populated `CONNECTOR_DATABASE_URL` / `ENTERPRISE_CONNECTOR_DATABASE_URL` in `.dev.vars`.
- `npm.cmd run hyperdrive:create`: bound `HYPERDRIVE` (`learn-mcp-step-11-shared-db`, `PENDING_NEON_HYPERDRIVE`). Because the Cloudflare account already holds 10 Hyperdrive configs across steps 6–11, the dedicated enterprise tier routes through the `ENTERPRISE_CONNECTOR_DATABASE_URL` Worker secret (`src/db.ts` tenant router) with `stockroom_app` (`NOBYPASSRLS`).
- `npm.cmd run deploy`: deployed `learn-mcp-step-11` (`USER_STATE` Durable Object with `new_sqlite_classes` v1 migration) to `https://learn-mcp-step-11.ubaid-raza.workers.dev`.
- `npm.cmd run embed` & `npm.cmd run eval:retrieval`: embedded 12 policy passages + 7 products per tenant with `@cf/baai/bge-m3`; live pgvector eval passed `10/10 (100.0%)` top-3 and `2/2 (100.0%)` abstentions.
- `.\node_modules\.bin\tsc.cmd --noEmit`: passed (0 errors).
- `npm.cmd test`: **38 passed, 0 failed, 0 skipped** (including `test/user-state.node.test.mjs`, `test/skills.node.test.mjs`, live pgvector isolation, and live cross-tenant RLS isolation).
- Live HTTP smoke check: `/` (`200`), `/.well-known/oauth-protected-resource` (`200`), `/.well-known/oauth-authorization-server/api/auth` (`200`), and `POST /mcp` unauthenticated (`401 Bearer resource_metadata=...`).

## Claude and ChatGPT evidence

- Both clients are connected to the Step 11 `/mcp` endpoint. The multi-turn draft-order flow was tested through submission, and `view_draft` confirmed the submitted draft was cleared.
- The per-user write limit was tested in both clients; after the limit was reached, the write tool returned the recoverable rate-limit error with retry guidance.
