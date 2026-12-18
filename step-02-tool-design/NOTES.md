# Step 02 notes: Designing Good Tools

Live server: https://learn-mcp-step-02.ubaid-raza.workers.dev/mcp

Live version: `af3b3a43-8d17-4ffd-bfa8-493e539a4895`

Route: FDE Hackathon

Hours: in class ___ | at home ___ | total ___

Defence video: none for this step

## What I built and how to run it

I replaced step 01's demo tools with a notes toolset for Stockroom's sales reps: `list_notes`, `get_note`, `create_note` and `delete_note`. Notes live in a Workers KV namespace bound as `NOTES`, with keys shaped as `note:<id>`, so no note is kept in the Worker's memory. `list_notes` returns short previews and a cursor; `get_note` returns one full note. `create_note` and `delete_note` return structured results, and delete is marked destructive so a host can confirm it.

Run locally with `npm install`, `npm run dev`, then point the MCP Inspector at the printed `/mcp` URL. Run checks with `npm run typecheck`, `npm test`, and `npx cf build`. The KV namespace was created with `npx cf kv namespaces create --title learn-mcp-step-02-notes` and bound in `cloudflare.config.ts`.

Verification: `npm run typecheck`, `npm test` (3/3) and `npx cf build` passed. Local `/mcp` returned all four tools with their schemas. Live `/mcp` returned the same four tools, and a live `create_note` → `get_note` → `delete_note` round trip worked against the bound KV namespace. The earlier Wrangler-created version on this Worker name was replaced by this `cf` version.

## My decisions

I used one Zod 4 schema per tool input and output, so the TypeScript type, runtime check and JSON Schema cannot drift apart. Tool names and the first words of descriptions use the words a sales rep would say. Reads are `readOnlyHint`, deletes are `destructiveHint`, and `list_notes` uses small pages because long note bodies waste the model's context. Note text is labelled as untrusted user data in results. `src/bad-tool-design.ts` and `TOOL-DESIGN.md` compare this with a vague, loosely typed tool.

## Screenshots

Screenshots are still pending and will be done at the end of the hackathon; they are not part of this commit.

- `claude.png`: pending, to be captured after the live Claude tool-selection test
- `chatgpt.png`: pending, to be captured after the live ChatGPT tool-selection test

## Practice

Practice: pending

## Reflection

- What I learned: pending
- What was hard, and how I got past it: pending
- What I will learn next on my own: pending
