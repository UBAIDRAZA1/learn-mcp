https://learn-mcp-step-21.ubaid-raza.workers.dev/mcp

# Step 21 — Stockroom Inventory

## What was built

A remote, OAuth-protected MCP app on Cloudflare Workers. Better Auth stores users, organizations, and memberships in D1. Neon stores inventory and purchase orders with forced row-level security. The Worker also serves four MCP App widgets, uses Workers AI for embeddings, and has tenant-scoped Durable Object state and a purchase-order approval Workflow.

```mermaid
flowchart LR
  Clients[Claude and ChatGPT] -->|OAuth + MCP| Worker[Cloudflare Worker]
  Worker --> Auth[D1: users, organizations, memberships]
  Worker --> Neon[Neon: tenant-scoped inventory and policies]
  Worker --> AI[Workers AI embeddings]
  Worker --> State[Durable Objects: user drafts]
  Worker --> Workflow[Purchase-order approval Workflow]
  Worker --> KV[KV: company settings cache]
```

## Deployment and setup

- Worker: `learn-mcp-step-21` (default env); MCP URL is the first line of this file.
- Better Auth schema was migrated in D1. Deployment health and OAuth discovery were verified.
- Shared and enterprise Neon schemas and least-privilege connector roles are configured. Demo inventory, purchase orders, policy passages, and product embeddings were seeded for the two signed-up workspaces.
- Add the MCP URL in Claude or ChatGPT, complete OAuth sign-in, enable the connector in a new chat, and review each tool action before approving it.

## Verification

- TypeScript check passed; offline tests: **11/11**.
- Forced-RLS integration checks: **2/2** (shared and enterprise databases).
- Retrieval evaluation: **8/8**, including correct abstentions.
- Inventory evaluation references: **25/25** tools/widgets.

## Three-minute demo

1. Show the inventory dashboard and explain its stock value, low-stock count, and open purchase orders.
2. Filter the stock table to low-stock SKUs and open the reorder form; do not submit an order.
3. Show the purchase-order list and its approval status.
4. Explain that company context comes from the authenticated membership and that Neon RLS isolates every tenant.

## Client validation and pricing

`CLIENT.md` still labels its client profile, discovery notes, and acceptance tests as assumptions or drafts. No real client interview or client-approved acceptance results are recorded here.

Draft price: **$199/month**. The preliminary infrastructure estimate is **$3–$5 per workspace/month**, excluding support time; validate both figures with a real client before presenting them as agreed pricing.
