https://learn-mcp-step-18.ubaid-raza.workers.dev/mcp

# Step 18: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT — Notes

## Live Deployment Summary

- **Worker Name:** `learn-mcp-step-18` (with `env.staging` -> `learn-mcp-step-18-staging` and `env.production` -> `learn-mcp-step-18-prod` configured in `wrangler.jsonc`)
- **Live MCP URL:** `https://learn-mcp-step-18.ubaid-raza.workers.dev/mcp`
- **Deployed Version ID:** `36a953f6-2a09-43a2-a08b-33f99f4935cc`
- **Live HTTP Endpoint Checks:**
  - `GET /` -> `200 OK`
  - `GET /.well-known/oauth-protected-resource` -> `200 OK`
  - `GET /.well-known/oauth-authorization-server/api/auth` -> `200 OK`
  - `POST /mcp` (unauthenticated) -> `401 Unauthorized` (`WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-18.ubaid-raza.workers.dev/.well-known/oauth-protected-resource/mcp"`)
- **Provisioned Queues & Workflow:**
  - `order-imports-step-18` + DLQ `order-imports-step-18-dlq`
  - `stockroom-events-step-18` + DLQ `stockroom-events-step-18-dlq`
  - Workflow `generate-sales-report-step-18`
- **Neon Branches:**
  - Shared & Enterprise branches migrated (`0001`–`0013`), `stockroom_app` (`rolbypassrls = false`) configured on both, seeded (`8` customers, `7` products, `22` orders), and embedded (`3` policy docs / `12` passages + `7` products each) via `https://learn-mcp-step-18.ubaid-raza.workers.dev/ai/embed`.

## Multi-Environment Setup, CI/CD & Release Tooling Built

1. **`wrangler.jsonc` & `package.json`:**
   - Isolated `dev` (`learn-mcp-step-18`), `staging` (`learn-mcp-step-18-staging`), and `production` (`learn-mcp-step-18-prod`) environments with separate queue names, workflows, and `BETTER_AUTH_URL`, plus Workers Logs & Traces enabled (`observability`).
   - Added npm scripts: `deploy:staging`, `deploy:production`, `rollback:production`, `versions:list`, `tail:prod`.
2. **Gated CI/CD Pipeline (`.github/workflows/step-18-cd.yml`):**
   - Runs `npm run typecheck`, `npm test`, `npm run test:workers`, and `npm run evals -- --validate-only` on every push/PR touching Step 18.
   - When `ENABLE_CLOUDFLARE_CD=true` and Cloudflare secrets are set, merges to `main` deploy to `staging`, run automated evals against staging, and gate `production` deployment behind manual GitHub environment approval.
3. **Production Docs & Tests:**
   - `DEPLOYMENT.md`: Staging/production isolation architecture, custom domain DNS setup, per-env secret pushing, gradual version rollouts, and instant rollback commands.
   - `CROSS-CLIENT-TEST-PLAN.md`: Structured manual pass matrix across `claude.ai`, `Claude Desktop`, and `ChatGPT` covering auth discovery, all core tools, all `4` React widgets, elicitation/confirmation fallback, prompt injection defense, async queues/workflows, events, and audit logs.
   - `RELEASE-CHECKLIST.md`: Pre-release gate, 15-minute post-release monitoring checklist, and rollback procedure.
   - `test/release.node.test.mjs`: Automated assertions verifying staging vs production isolation, scripts, CI/CD workflow gates, and runbooks.

## Verified Automated Results

- **TypeScript (`npm run typecheck`):** `0` errors
- **Node Unit, Integration, Security, Release & Isolation Suite (`npm test`):** **69/69 passed** (`0` failed, `0` skipped)
- **Retrieval Benchmark (`npm run eval:retrieval`):** `foundInTop3 = 10/10 (100.0%)`, `correctAbstentions = 2/2 (100.0%)`
- **30-Prompt Eval Validation (`npm run evals -- --validate-only`):** `30/30` valid against `34` tools & `4` widgets (`evals/results.json`)

## Claude and ChatGPT Verification

- **Claude:** verified the recent-orders table, monthly revenue chart, and company policy result.
- **ChatGPT:** verified the recent-orders table and monthly revenue chart.

## Project Defence Link

- **Project defence video URL (< 5 minutes):** not included in the Step 18 files or supplied in this chat. Add the unlisted recording link here before submitting this milestone.
