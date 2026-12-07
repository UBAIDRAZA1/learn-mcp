# Good and bad notes tool design

The intentionally flawed tool is isolated in `src/examples/bad-notes-tool.ts`. It is not imported or registered by the production Worker in `src/index.ts`; its success messages are examples, not real note operations.

| Design area | Better tools in `src/index.ts` | Deliberately bad `do_stuff` example |
| --- | --- | --- |
| Names and descriptions | Names such as `get_note` and `delete_note` say which action to use. Descriptions explain when to use each tool. | `do_stuff` and “Handles notes” do not distinguish listing, reading, creating, or deleting. |
| Input validation | Required IDs are UUIDs; note content has clear length limits; list pages have a bounded limit and cursor. | Every field is optional, strings have no useful constraints, and `action` accepts any text. |
| Structured output | Each tool has an output schema, structured content, and a short text summary. | There is no output schema or structured content; “Done” does not say what happened or identify a note. |
| Annotations and safety | Read tools are marked read-only; `delete_note` is marked destructive. | Annotations are missing, so the host gets no useful safety hints. |
| Actionable errors | Missing notes return an MCP tool error explaining what to check or call next. | Every failure is hidden behind “Something went wrong,” without identifying the problem. |

Use the production tools as the pattern. The bad example intentionally pretends to succeed and should not be used for real note storage.
