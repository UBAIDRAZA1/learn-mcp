# Stockroom Directory Distribution & Submission Package (`step-20-billing-and-distribution`)

## 1. Public Listing vs. Custom Connector Decision

- **Custom Connector (`claude.ai` / ChatGPT Custom Plugin):** Use for single-client enterprise deployments with dedicated Neon branches (`ENTERPRISE_HYPERDRIVE`), private OIDC/SAML SSO, or custom internal playbooks.
- **Public Directory Listing (Claude Connectors Directory & ChatGPT Plugin Directory):** Use for Stockroom's self-serve SaaS edition backed by Starter Free (`$0/mo`), Growth Pro (`$29/mo`), and Scale Team (`$99/mo`) plans billed via Stripe Checkout outside the chat.

---

## 2. Claude Connectors Directory & ChatGPT Plugin Checklist

| Requirement | Status | Implementation in `learn-mcp-step-20` |
| --- | --- | --- |
| **OAuth 2.1 Auth (CIMD/PKCE, no static bearer)** | Ready | Better Auth + `@better-auth/mcp` + `@better-auth/cimd`, protected-resource & auth-server well-known metadata, exact `aud` & `iss` validation |
| **Tool Names & Annotations** | Ready | All tool names `<= 64` chars snake_case; `readOnlyHint`, `destructiveHint`, `idempotentHint` set accurately on every tool |
| **Widget Layout & Theming** | Ready | All 5 React MCP App widgets (`orders-table`, `sales-chart`, `order-form`, `task-status`, `sales-dashboard`, `plan-usage` — 6 total) use standard `@modelcontextprotocol/ext-apps`, host CSS theme variables (`light`/`dark`), no nested scrolls, no `window.openai` |
| **External Links (`Allowed link URIs`)** | Ready | `upgrade_plan` & `plan-usage` widget use `app.openLink` / URL-mode elicitation pointing strictly to `https://checkout.stripe.com` and `https://learn-mcp-step-20.ubaid-raza.workers.dev` |
| **Billing Outside the Chat** | Ready | Stripe Checkout runs on Stripe's hosted HTTPS pages; verified webhooks (`Stripe-Signature` HMAC-SHA256) sync Neon `public.company_billing` |
| **Per-Company Metering & Server Gate** | Ready | Monthly quota counted atomically in company Durable Object (`org:<orgId>:company`) and verified before every non-billing tool call |
| **Destructive & Costly Confirmations** | Ready | Form-mode elicitation + HMAC-sealed `requestState` (with two-call fallback) on destructive & high-quota tools (`cancel_order`, `clear_draft`, `remove_member`, `cancel_sales_report`, annual reports) |
| **Reviewer Test Account** | Prepared below | Dedicated seeded sandbox company on Shared tier with anonymized demo orders & policy docs |
| **Privacy Policy & Terms Drafts** | Included below | Sections 3 & 4 |
| **Submission Screenshots** | Manual capture | `3–5` PNGs >= `1000px` wide cropped to widget/app output (no prompt text in frame for Claude directory) |

---

## 3. Privacy Policy (Draft)

- **Controller:** Stockroom Back-Office Software (`support@stockroom.example`).
- **Data Collected:** Authenticated user email, company (`orgId`), role, sales orders, customer/product catalog records, audit logs (`toolName`, `outcome`, `requestId`), and Stripe billing status (`stripe_customer_id`, `stripe_subscription_id`, active plan tier).
- **Secrets & Card Data:** Stockroom never receives or stores credit card numbers, CVVs, or raw OAuth tokens. All payments are processed directly by Stripe over HTTPS Checkout.
- **Model Training & Retention:** Business rows stay isolated per company via Neon Row-Level Security (`app.tenant_id`). Records are never used to train foundation models and are deleted within 30 days of account termination.

---

## 4. Terms of Service (Draft)

- **Subscriptions & Quotas:** Starter Free (`25` tool calls/month), Growth Pro (`$29/mo`, `1,000` calls/month + bulk CSV imports & durable reports), Scale Team (`$99/mo`, `10,000` calls/month).
- **Acceptable Use:** Customers may only connect authorized company members; automated scraping beyond plan quotas or cross-tenant probing results in automatic `403`/`429` throttling or account suspension.
- **Availability & Rollbacks:** Deployed on Cloudflare Workers with automated CI tests, cross-tenant checks, and versioned rollback SLAs.

---

## 5. Directory Reviewer Test Account Plan

- **Endpoint URL:** `https://learn-mcp-step-20.ubaid-raza.workers.dev/mcp`
- **Reviewer Account (Non-production seeded sandbox company):**
  - Company: `Stockroom Reviewer Demo Co` (`org_id: 684287e4-ccc4-4e78-96b1-fd5fa52d73dd`, seeded with `8` customers, `7` SKUs, `22` orders, `3` sales policy documents).
  - Pre-seeded credentials stored securely in the reviewer portal submission notes (admin role for testing `get_my_plan` + `upgrade_plan` in Stripe Test Mode).
- **What Remains Before Submitting Live to Public Directories:**
  1. Bind a production custom domain (e.g. `https://mcp.stockroom.app`) and publish live `Privacy Policy` and `Terms` URLs.
  2. Set live Stripe price IDs (`STRIPE_PRICE_ID_PRO`, `STRIPE_PRICE_ID_TEAM`) and capture `3–5` clean `>=1000px` cropped PNG screenshots showing each widget cleanly in light & dark themes.
