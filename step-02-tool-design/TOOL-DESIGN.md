# Tool design comparison

The server uses `list_notes`, `get_note`, `create_note` and `delete_note`. `src/bad-tool-design.ts` keeps a deliberately bad version of one tool for comparison only; it is not registered by the Worker.

| Choice | Good version | Bad version |
| --- | --- | --- |
| Name | `create_note` uses the words a sales rep says. | `data` matches nothing a user would say, so clients that find tools by searching the user's words may never load it. |
| Description | Says when to use the tool and what it returns. | No description, so the model has no reason to choose it. |
| Input schema | Required title and body with length limits; tags capped at ten. | One optional string, so invalid calls reach the handler. |
| Output | `structuredContent` with an output schema plus a short text summary. | Plain text only, so code cannot rely on the result. |
| Annotations | Delete is marked destructive; reads are marked read-only. | No hints, so the host cannot ask before a destructive action. |
| Errors | Says what happened and what to call next. | Always returns "ok", even when nothing worked. |

The good toolset also keeps note text in Workers KV, not in the Worker's memory, because any copy of the Worker may answer the next request. Note bodies are labelled as untrusted user data in tool results, so a note that contains instructions is treated as data, not as a command.
