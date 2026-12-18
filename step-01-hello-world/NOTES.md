# Step 01 notes: Hello World: A Minimal Remote MCP Server on Cloudflare

Live server: https://learn-mcp-step-01.ubaid-raza.workers.dev/mcp

Route: FDE Hackathon

Hours: in class ___ | at home ___ | total ___

Defence video: none for this step

## What I built and how to run it

I built a TypeScript remote MCP server on Cloudflare Workers. It serves `/mcp` with Cloudflare's stateless `createMcpHandler`, creating a fresh MCP server for each request. It exposes two read-only tools: `greet` and `get_time`.

Run it locally with `npm install`, `npm run dev`, then point the MCP Inspector at the printed local `/mcp` URL. A local `tools/list` request to `http://localhost:8787/mcp` listed both tools with their schemas. Run checks with `npm run typecheck`, `npm test`, and `npx cf build`. I deployed to Cloudflare as `learn-mcp-step-01`; a `tools/list` request to the live `/mcp` URL returned `greet` and `get_time`. Connect that URL once in Claude as a custom connector and in ChatGPT as a custom MCP server.

## My decisions

I used `@modelcontextprotocol/server` v2, not the v1 `@modelcontextprotocol/sdk` package. The handler is created once at module level, while the MCP server and its tools are created inside the factory for every request, so no request data is kept in the Worker's memory. Both tools have Zod input and output schemas, clear descriptions, and `readOnlyHint` annotations. `get_time` returns a recoverable MCP error for an invalid IANA timezone.

## Screenshots

Screenshots are still pending and will be done at the end of the hackathon; they are not part of this commit.

- `claude.png`: pending, to be captured after the live Claude test
- `chatgpt.png`: pending, to be captured after the live ChatGPT test

## Practice

Practice: pending

## Reflection

- What I learned: pending
- What was hard, and how I got past it: pending
- What I will learn next on my own: pending
