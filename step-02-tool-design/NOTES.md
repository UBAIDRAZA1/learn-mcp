
https://learn-mcp-step-02.ubaid-raza.workers.dev/mcp

# Step 02 – Designing Good Tools

## Live MCP Server

**Endpoint:** https://learn-mcp-step-02.ubaid-raza.workers.dev/mcp

**Transport:** Streamable HTTP

## Available Tools

This MCP server provides four notes management tools:

1. `list_notes` – Lists saved notes with their IDs, contents, and creation timestamps.
2. `get_note` – Retrieves a specific note using its ID.
3. `create_note` – Creates a note using its content.
4. `delete_note` – Deletes a note using its ID.

## Technology and Architecture

- **Runtime:** Cloudflare Workers
- **Storage:** Cloudflare Workers KV
- **KV Binding:** `NOTES`
- **Architecture:** Stateless MCP server

Notes are stored in Cloudflare Workers KV instead of Worker memory so they remain available across separate requests and Worker instances.

KV is eventually consistent, meaning updates may take some time to appear across different locations.

## Tool Design

- Input schemas validate tool arguments and prevent invalid inputs.
- Clear tool names and descriptions help models select the correct tool.
- Structured content provides machine-readable results alongside readable text.
- Tool annotations communicate whether tools are read-only or destructive.
- Actionable errors help models understand and recover from failures.

## Connecting with MCP Inspector

1. Run `npx @modelcontextprotocol/inspector` from this project directory.
2. Select **Streamable HTTP** as the transport.
3. Enter the live MCP endpoint shown above.
4. Click Connect.
5. Open the Tools tab to test the four available tools.

## Testing

The server was deployed to Cloudflare Workers and tested using MCP Inspector, Claude, and ChatGPT.
