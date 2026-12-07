# Step 03: Resources and Prompts

https://learn-mcp-step-03.ubaid-raza.workers.dev/mcp

## Project Overview

This project extends Step 02 by implementing the remaining two MCP primitives: Resources and Prompts.

The server uses Cloudflare Workers, the MCP TypeScript SDK, and Cloudflare KV for persistent note storage.

- Worker name: `learn-mcp-step-03`
- MCP endpoint: `https://learn-mcp-step-03.ubaid-raza.workers.dev/mcp`
- KV namespace binding: `NOTES`
- KV namespace ID: `c32dfcb4903a4f3686d5667dedaeabe4`

## 1. MCP Tools

Tools allow the AI model to perform actions on the notes stored in KV.

| Tool | Description |
|---|---|
| `list_notes` | Lists all saved notes, including their IDs and creation timestamps. |
| `get_note` | Retrieves a specific note using its ID. |
| `create_note` | Creates and saves a new note. |
| `delete_note` | Deletes an existing note using its ID. |

All four tools were implemented and tested successfully.

## 2. MCP Resources

Resources expose note data through readable resource URIs.

### Resource template

`note://{id}`

### Implemented functionality

- Registers the `note://{id}` resource template.
- Implements `resources/list` to discover available note resources.
- Implements `resources/read` to retrieve note content.
- Uses note IDs to identify individual resources.
- Returns note content as `text/plain`.
- Handles invalid and missing note IDs.

### Resource testing

The following operations were tested successfully using MCP Inspector:

- Resource template discovery.
- Resource listing.
- Reading individual note resources.
- Retrieving the expected note content.

## 3. Resource Change Notifications

The server sends resource-list-changed notifications after successful note creation and deletion.

- Notification after successful `create_note`.
- Notification after successful `delete_note`.
- Notifications are connected to the MCP server's resource-change notification mechanism.
- Notification behavior was verified successfully.

## 4. MCP Prompt: summarize_notes

The server implements the `summarize_notes` prompt.

### Optional argument

| Argument | Description |
|---|---|
| `tag` | Optional text used to filter notes by matching their content. |

### Prompt behavior

- Without a tag, the prompt requests a summary of all notes.
- With a tag, the prompt requests a summary of matching notes.
- Instructs the model to discover notes using `list_notes`.
- Instructs the model to follow pagination when retrieving notes.
- Instructs the model to retrieve relevant note content using `get_note` and `note://{id}` resources.

### Prompt testing

The prompt was successfully tested using MCP Inspector.

- Prompt discovery through `prompts/list`.
- Prompt execution without the optional `tag`.
- Prompt execution with `tag=inspector`.
- Expected prompt instructions returned successfully.

## 5. MCP Primitives: Feature Classification

| Feature | MCP Primitive | Reason |
|---|---|---|
| `list_notes` | Tool | Performs an action to retrieve saved notes. |
| `get_note` | Tool | Retrieves a specific note. |
| `create_note` | Tool | Creates and stores a note. |
| `delete_note` | Tool | Deletes a saved note. |
| `note://{id}` | Resource | Exposes note content through a readable URI. |
| `resources/list` | Resource | Discovers available note resources. |
| `resources/read` | Resource | Reads the contents of a resource. |
| `summarize_notes` | Prompt | Provides reusable instructions for summarizing notes. |

## 6. Prompts and Skills

MCP Prompts provide reusable instructions that a client can present to an AI model.

Skills provide reusable procedures and instructions that an agent can load and follow when needed.

In Step 10, skills are explored as a way to organize reusable agent capabilities and workflows.

The client or host discovers and loads available skills, and the model follows their instructions during the task.

## 7. MCP Inspector Testing

The local and deployed MCP server were tested using MCP Inspector.

Verified operations:

- Connect to the MCP server.
- Discover all four tools.
- Execute note creation.
- List saved notes.
- Retrieve individual notes.
- Delete notes.
- Discover resource templates.
- List resources.
- Read resource contents.
- Discover `summarize_notes`.
- Execute the prompt without a tag.
- Execute the prompt with a tag.
- Verify resource change notifications.

All implemented MCP features were tested successfully.

## 8. Cloudflare Deployment

The Step 03 Worker was successfully deployed to Cloudflare Workers.

- Worker: `learn-mcp-step-03`
- Live endpoint: `https://learn-mcp-step-03.ubaid-raza.workers.dev/mcp`
- KV binding: `NOTES`
- Existing KV namespace preserved.
- Deployed endpoint tested using MCP Inspector.

## 9. Claude Integration

The custom connector `Learn MCP Step 03` was connected successfully using the deployed MCP endpoint.

Verified:

- Connection established.
- All four notes tools available.
- Notes retrieved successfully.
- Note IDs verified.
- Note contents verified.
- Creation timestamps retrieved.
- Notes operations tested successfully.

## 10. ChatGPT Integration

The custom MCP connector was connected successfully using the deployed MCP endpoint.

Verified:

- Connection established.
- Notes retrieved successfully.
- Note IDs verified.
- Note contents verified.
- Creation timestamps retrieved.
- All saved notes retrieved.
- ChatGPT used the available notes tools to generate a summary of the saved notes.

## 11. Final Verification

| Requirement | Status |
|---|---|
| Step 02 functionality preserved | Complete |
| Cloudflare Worker deployed | Complete |
| Existing `NOTES` KV binding preserved | Complete |
| Four MCP tools implemented | Complete |
| Resource template implemented | Complete |
| Resource listing implemented | Complete |
| Resource reading implemented | Complete |
| Resource change notifications | Verified |
| `summarize_notes` prompt implemented | Complete |
| Prompt with optional tag | Verified |
| MCP Inspector testing | Complete |
| Claude integration | Verified |
| ChatGPT integration | Verified |
| Deployment endpoint | Verified |

**Step 03 implementation, testing, deployment, and client integration are complete.**
