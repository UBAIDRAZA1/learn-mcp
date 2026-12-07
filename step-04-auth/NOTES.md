https://learn-mcp-step-04.ubaid-raza.workers.dev/mcp

# Step 04: Authorization with Better Auth and D1

## Implementation status

- Better Auth MCP OAuth provider configured for Claude and ChatGPT.
- Cloudflare D1 database `learn-mcp-auth` (`e4ec3c44-046c-476f-83ec-b832fd5df8ad`) stores Better Auth users, sessions, OAuth clients and organization memberships.
- Dynamic Client Registration is enabled as the backward-compatible fallback.
- CIMD draft-00 support is enabled for the MCP 2026-07-28 profile.
- The `/mcp` endpoint verifies JWT signature, issuer, audience and expiry.
- KV keys are tenant-and-user scoped:
  `org:<orgId>:user:<userId>:note:<noteId>`
- The `list_company_members` tool re-checks the caller's role on every request.
- First sign-in creates a personal organization with an `admin` member.

## Deployment

The existing Worker is `learn-mcp-step-04`; its URL is
`https://learn-mcp-step-04.ubaid-raza.workers.dev`. The existing D1
database is `learn-mcp-auth`, ID
`e4ec3c44-046c-476f-83ec-b832fd5df8ad`. Do not create another database or
run `auth:schema`: this Worker uses Better Auth's built-in D1 adapter, and a
Drizzle-generated schema does not match its runtime column names.

The deployed migration command is:

```cmd
npm.cmd run auth:migrate
```

It uses the secret-protected Worker migration endpoint and the D1 binding in
`wrangler.jsonc`. The latest run reported `No migrations needed`.

## Verification

- [x] Unauthorized `/mcp` requests return 401 and discovery metadata.
- [x] Sign-up created one user, one personal organization and one admin membership.
- [x] Two users in the same company cannot read each other's notes.
- [x] A member cannot call `list_company_members`.
- [x] An admin sees only members of their own company.
- [x] Resources and prompts only expose notes for the current user.
- [x] Claude sign-in and note operations work.
- [x] ChatGPT sign-in and note operations work with a new Step 04 test note.

On 2026-12-03, ChatGPT created note
`3e8c08c2-939a-4e52-a302-7831a3e8d0ff` with the exact text
`Step 04 auth test 2026-12-03`, retrieved it by ID, and confirmed it in the
notes list. The list also contained two historical notes from earlier step
testing. This single-account flow does not by itself prove cross-user
isolation.

On 2026-12-03, Claude created note `9c585609-3701-4cd8-a1c0-7afe837f681e`
with the exact text `Step 04 Claude test 2026-12-03`, then retrieved it by ID

## Local validation

- `npm.cmd run typecheck`: passed.
- `npm.cmd run test:auth-flow`: passed, 3 tests.
- `npm.cmd run test:migration-auth`: passed, 2 tests.
- `npm.cmd test`: could not start the Cloudflare Vitest workers (`write EOF`); the
  full suite is not verified.

## Remaining submission work

- Record the Step 04 project defence and add its link here.
- Review the step files in GitHub Desktop, commit, create `step-04-done`,
  push to your fork, then submit the form once.

## SSO and Enterprise-Managed Authorization

SSO lets an employee sign in through a company identity provider before the
MCP OAuth flow continues. Enterprise-Managed Authorization is a separate
MCP extension in which the company authorizes the AI app once and supplies
an ID-JAG. A server accepting it must verify the ID-JAG's issuer, audience,
signature keys and expiry, map subject and email to a local user and company,
and issue its own MCP access token. This implementation does not enable
Enterprise-Managed Authorization because Better Auth support must be verified
for the exact deployed package version.
