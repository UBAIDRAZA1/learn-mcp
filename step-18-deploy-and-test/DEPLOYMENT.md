# Production Deployment Architecture (`step-18-deploy-and-test`)

Stockroom isolates **dev**, **staging**, and **production** across Cloudflare Workers, Neon branches, D1/KV/Durable Objects, Queues, Workflows, and OAuth secrets.

## 1. Environments (`wrangler.jsonc`)

| Environment | Worker Name | Endpoint URL | Queues | Workflow | Purpose |
| --- | --- | --- | --- | --- | --- |
| `dev` (default) | `learn-mcp-step-18` | `https://learn-mcp-step-18.ubaid-raza.workers.dev/mcp` | `order-imports-step-18`, `stockroom-events-step-18` | `generate-sales-report-step-18` | Bootcamp grading & active development |
| `staging` (`--env staging`) | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.ubaid-raza.workers.dev/mcp` | `order-imports-step-18-staging`, `stockroom-events-step-18-staging` | `generate-sales-report-step-18-staging` | Automated tests, cross-tenant suite & Claude eval gate before prod |
| `production` (`--env production`) | `learn-mcp-step-18-prod` | `https://learn-mcp-step-18-prod.ubaid-raza.workers.dev/mcp` (or custom domain) | `order-imports-step-18-prod`, `stockroom-events-step-18-prod` | `generate-sales-report-step-18-prod` | Customer-facing production traffic |

## 2. Custom Domain Binding (Optional DNS Zone)

When pointing a custom domain (for example `mcp.stockroom.app`), add `routes` inside `env.production` in `wrangler.jsonc`:

```jsonc
"routes": [
  { "pattern": "mcp.stockroom.app", "custom_domain": true }
]
```

Then set `BETTER_AUTH_URL="https://mcp.stockroom.app"` in `env.production.vars`, push production secrets (`npx wrangler secret put ... --env production`), and register the new HTTPS callback URL in your OAuth client settings.

## 3. Isolated Secrets & Databases Per Environment

- **Never share Neon branches or secrets across staging and production:**
  - `staging` Neon branch (`step-18-staging`) holds anonymized test tenants and runs automated CI cross-tenant tests.
  - `production` Neon branch (`step-18-prod`) holds paying customers under `stockroom_app` (`NOBYPASSRLS`) and forced RLS.
- Push per-environment secrets via Wrangler:
  ```bash
  npx wrangler secret put BETTER_AUTH_SECRET --env production
  npx wrangler secret put REQUEST_STATE_SECRET --env production
  npx wrangler secret put MIGRATION_SECRET --env production
  npx wrangler secret put CONNECTOR_DATABASE_URL --env production
  npx wrangler secret put ENTERPRISE_CONNECTOR_DATABASE_URL --env production
  ```

## 4. Gradual Rollouts & Instant Rollbacks

- Upload candidate release without shifting 100% traffic at once:
  ```bash
  npm run build:widgets
  npx wrangler versions upload --env production
  npx wrangler versions deploy --env production   # canary 10% -> 100%
  ```
- Inspect recent deployed versions:
  ```bash
  npm run versions:list
  ```
- Instant rollback to previous healthy version on elevated `5xx` or tool errors:
  ```bash
  npm run rollback:production
  ```
