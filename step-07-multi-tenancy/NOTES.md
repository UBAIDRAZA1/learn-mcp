https://learn-mcp-step-07.ubaid-raza.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

## What I built

- A tenant context resolved from the verified Better Auth token, with membership and role checked against D1 on each request.
- A database router that sends shared-tier companies to the shared Neon database with forced row-level security, and enterprise-tier companies to a dedicated Neon database.
- Company-scoped settings and member tools. Tenant helpers provide consistent company-prefixed keys and envelopes for later stateful and background-work steps.
- The isolation-model comparison and implementation decision are documented in [`TENANCY.md`](./TENANCY.md).

## Verification results (2026-12-03)

- `npm.cmd test`: passed, 21 tests, including cross-tenant coverage for shared and dedicated database tiers.
- `npx.cmd tsc --noEmit`: passed.
- `npm.cmd run deploy -- --dry-run`: passed.
- Live OAuth discovery returned 200. An unauthenticated `/mcp` request returned the expected 401 challenge.
- Claude and ChatGPT connected and returned the signed-in company's company/order data.

## Client verification

- Claude and ChatGPT both connected to the deployed Step 07 server.
- In both clients, I verified that two different companies see only their own company data.
- I tested a cross-company order request in both clients. The request was refused with `"not found"`, and no order was created.
- The cross-tenant automated test suite also passed for shared-tier and dedicated-tier companies.
