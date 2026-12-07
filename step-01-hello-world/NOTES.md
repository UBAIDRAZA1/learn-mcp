
# Step 01 — Hello World: Remote MCP Server

Live URL: https://learn-mcp-step-01.ubaid-raza.workers.dev

## Overview

Built a minimal remote MCP server using TypeScript, Cloudflare Workers, and Streamable HTTP.

## MCP Endpoint

https://learn-mcp-step-01.ubaid-raza.workers.dev/mcp

## Tools

### 1. greet
- Accepts a name.
- Returns a greeting message.

### 2. get_time
- Accepts an optional IANA timezone.
- Defaults to UTC.
- Returns ISO time and formatted local time.

## Architecture

- Cloudflare Workers
- TypeScript
- MCP SDK
- Cloudflare Agents SDK
- Zod
- Streamable HTTP
- Stateless MCP server handler

## Validation

- `npm run typecheck` — PASS
- `npm test` — PASS
- Concurrent greeting isolation test — PASS
- Requested timezone test — PASS
- MCP Inspector local connection — PASS
- MCP Inspector deployed connection — PASS
- Both MCP tools tested successfully — PASS

## Deployment

- Platform: Cloudflare Workers
- Worker name: learn-mcp-step-01
- Workers.dev subdomain: ubaid-raza
- Deployment date: 2026-11-28

## Status

Step 01 completed.
