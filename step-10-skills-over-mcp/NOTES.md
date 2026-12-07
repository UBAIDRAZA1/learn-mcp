https://learn-mcp-step-10.ubaid-raza.workers.dev/mcp

# Step 10: Skills over MCP

## What I built

- A shared `monthly-sales-review` skill, versioned in [`skills/monthly-sales-review/SKILL.md`](./skills/monthly-sales-review/SKILL.md), that guides the model through company settings, sales summaries, orders, policy search, widgets and recommendations.
- A tenant-specific `company-playbook` skill backed by `public.company_playbooks` in Neon. Row-level security scopes playbooks by `app.tenant_id`; the skill presents company values as quoted data, not model instructions.
- An admin-only `update_company_playbook` tool. Updates change the skill version and resource digest so supported clients can request approval again.
- Skills over MCP responses use private caching (`cacheScope: "private"`, `ttlMs: 0`). Cross-tenant tests cover `skills/list`, `skills/get`, `resources/read`, and admin-only updates.
- Tool descriptions were kept focused on tool behavior; multi-step sales-review guidance lives in the skill.

## Client tests

- Connected to the live `/mcp` endpoint in Claude and ChatGPT and tested a monthly sales review using the sales skill and company playbook.
- Checked the company-specific playbook using separate Shared and Enterprise company accounts; each account receives its own company information.
- Claude's OAuth sign-in issue was fixed by removing the incorrect issuer override. The Worker was redeployed and the Claude connector reconnected.
- ChatGPT's Skills over MCP support is partial. Core MCP tools remain testable if the client does not automatically load a skill; see the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix).

## Verification

- Neon migrations through `0008_company_playbooks.sql` were applied to the Step 10 Shared and Enterprise branches. Least-privilege `stockroom_app` roles and both Hyperdrive bindings are configured.
- The Worker is deployed as `learn-mcp-step-10` with its D1, KV, Hyperdrive and Workers AI bindings.
- Retrieval evaluation passed: **10/10 (100%)** top-3 results and **2/2 (100%)** abstentions.
- `npm.cmd test`: **34 passed, 0 failed, 0 skipped**, including skills, pgvector and cross-tenant isolation tests.
- `npx.cmd tsc --noEmit`: passed.
- `npx.cmd wrangler deploy --dry-run`: passed.
- Live OAuth metadata endpoints return `200`; unauthenticated `POST /mcp` returns the expected `401` Bearer challenge.

- Project-defence recording URL: not included in this NOTES update.

The project-defence link is required for the Step 10 milestone submission. Add the recording URL here when available.
