# Production Release Checklist & Rollback Runbook (`step-18-deploy-and-test`)

## 1. Pre-Release Gate (Must All Be Green Before Deploying Production)

- [ ] Bump version & changelog note in `package.json` / `NOTES.md`.
- [ ] Run `npm run typecheck` (`0` TypeScript errors, all 4 widgets built).
- [ ] Run `npm test` — all unit, MCP integration, security, and **cross-tenant RLS & pgvector isolation tests** pass.
- [ ] Run `npm run eval:retrieval` (`foundInTop3 = 10/10`, `correctAbstentions = 2/2`).
- [ ] Run `npm run evals` (with `ANTHROPIC_API_KEY` against staging) and verify zero tool-selection regressions (`npm run evals -- --validate-only` in offline CI).
- [ ] Verify `.dev.vars` is excluded from Git and per-environment secrets are set in Cloudflare (`staging` vs `production`).

## 2. Deployment & Gradual Rollout

1. Push to `main` so `.github/workflows/step-18-cd.yml` runs tests + evals and deploys `staging` (`learn-mcp-step-18-staging`).
2. Verify staging health (`GET /`, `GET /.well-known/oauth-protected-resource`, `POST /mcp -> 401`) and smoke-test in Claude/ChatGPT.
3. Approve the `production` gate in GitHub Actions (or run `npm run deploy:production` for emergency hotfixes).
4. Optional progressive rollout with `wrangler versions upload` -> `wrangler versions deploy` (`10%` canary for 10 minutes before `100%`).

## 3. Post-Release Monitoring (First 15 Minutes)

Stream real-time structured logs:
```bash
npx wrangler tail --format json
```
Or inspect Cloudflare Dashboard → **Workers & Pages** → **Logs & Traces**:
- Filter `event = "mcp.tool.call"` and verify `result = "ok"`, zero unexpected `401`/`403`/`500` bursts.
- Verify custom trace spans (`db.transaction`, `queue.consume.imports`, `queue.consume.events`, `workflow.sales_report`) complete within SLO (`< 500ms` p95 DB tx).
- Verify DLQ counts (`order-imports-step-18-dlq`, `stockroom-events-step-18-dlq`) remain `0`.

## 4. Instant Rollback Procedure

If error rate > 1% or any cross-tenant / auth anomaly appears:

```bash
npm run versions:list
npm run rollback:production
```
(Or for the default grading deployment: `npx wrangler rollback`.)
Record the rolled-back version ID, incident summary, and root cause in `NOTES.md` before attempting another release.
