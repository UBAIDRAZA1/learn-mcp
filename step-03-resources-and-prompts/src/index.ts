import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

const NOTE_PREFIX = "note:";

const noteSchema = z.object({
  id: z.string().uuid(),
  content: z.string().min(1).max(2000),
  createdAt: z.iso.datetime(),
});

type Note = z.infer<typeof noteSchema>;

const noteIdSchema = z
  .string()
  .uuid()
  .describe("The UUID returned when the note was created.");

const listNotesInput = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("Maximum notes to return on this page (1–100; defaults to 20)."),
  cursor: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe("The next-page cursor returned by the previous list_notes call."),
});

const listNotesOutput = z.object({
  notes: z.array(noteSchema),
  hasMore: z.boolean(),
  nextCursor: z.string().optional(),
});

const getNoteOutput = z.object({ note: noteSchema });

const createNoteInput = z.object({
  content: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .describe("The account note to save, between 1 and 2000 characters."),
});

const deleteNoteOutput = z.object({
  id: z.string().uuid(),
  deleted: z.boolean(),
});

function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

async function readNote(key: string): Promise<Note | null> {
  const stored = await env.NOTES.get<unknown>(key, "json");
  if (stored === null) {
    return null;
  }

  const parsed = noteSchema.safeParse(stored);
  if (!parsed.success) {
    throw new Error(`Stored note at ${key} is invalid: ${parsed.error.message}`);
  }

  const keyId = key.slice(NOTE_PREFIX.length);
  if (parsed.data.id !== keyId) {
    throw new Error(`Stored note ID does not match its KV key: ${key}`);
  }

  return parsed.data;
}

async function listAllNotes(): Promise<Note[]> {
  const notes: Note[] = [];
  let cursor: string | undefined;

  do {
    const page = await env.NOTES.list({
      prefix: NOTE_PREFIX,
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    });
    const storedNotes = await Promise.all(
      page.keys.map((key) => readNote(key.name)),
    );
    notes.push(...storedNotes.filter((note): note is Note => note !== null));

    if (page.list_complete) {
      cursor = undefined;
    } else if (page.cursor === undefined) {
      throw new Error("Workers KV returned an incomplete notes page without a cursor.");
    } else {
      cursor = page.cursor;
    }
  } while (cursor !== undefined);

  return notes;
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-step-02",
    version: "1.0.0",
  });

  const noteTemplate = new ResourceTemplate("note://{id}", {
    list: async () => {
      const notes = await listAllNotes();
      return {
        resources: notes.map((note) => ({
          uri: `note://${note.id}`,
          name: `Stockroom note ${note.id}`,
          title: `Account note ${note.id}`,
          description: `Created ${note.createdAt}`,
          mimeType: "text/plain",
        })),
      };
    },
  });

  server.registerResource(
    "stockroom-notes",
    noteTemplate,
    {
      title: "Stockroom account notes",
      description: "Read a Stockroom account note by its note:// URI.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const id = variables.id;
      if (typeof id !== "string" || !noteIdSchema.safeParse(id).success) {
        throw new ResourceNotFoundError(
          uri.href,
          "The note URI must contain a valid note UUID.",
        );
      }

      const note = await readNote(`${NOTE_PREFIX}${id}`);
      if (note === null) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note was found for ${uri.href}.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            text: note.content,
            mimeType: "text/plain",
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize account notes",
      description:
        "Summarize all available Stockroom account notes, optionally focusing on notes matching a tag.",
      argsSchema: z.object({
        tag: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("Optional tag to match against note content."),
      }),
    },
    ({ tag }) => {
      const focus = tag
        ? `Focus only on notes matching this tag: ${JSON.stringify(tag)}. Notes have no separate tag field, so match the tag against their text. If none clearly match, say so.`
        : "No tag filter was provided, so summarize all available notes.";

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Summarize the user's Stockroom account notes. ${focus}

Use the list_notes tool to discover notes and follow its pagination cursor until you have found all relevant notes. Use get_note and read each relevant note://{id} resource to retrieve the full note text. Base the summary only on retrieved notes, cite their IDs, and do not invent details. Organize the result into key updates and follow-ups. If no relevant notes are available, say so.`,
            },
          },
        ],
      };
    },
  );

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved Stockroom account notes, including each note's ID and content. Use the returned nextCursor to fetch another page. Workers KV is eventually consistent, so changes made in another region may take up to a minute to appear.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ limit, cursor }) => {
      const page = await env.NOTES.list({
        prefix: NOTE_PREFIX,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });

      const storedNotes = await Promise.all(
        page.keys.map((key) => readNote(key.name)),
      );
      const notes = storedNotes.filter(
        (note): note is Note => note !== null,
      );
      const result = page.list_complete
        ? { notes, hasMore: false }
        : { notes, hasMore: true, nextCursor: page.cursor };
      const noteDetails = notes
        .map(
          (note) =>
            `ID: ${note.id}\nContent: ${note.content}\nCreated: ${note.createdAt}`,
        )
        .join("\n\n");
      const paginationSummary = result.hasMore
        ? "Use the next-page cursor to continue."
        : "There are no more pages.";

      return {
        content: [
          {
            type: "text",
            text:
              notes.length === 0
                ? `No notes found on this page. ${paginationSummary}`
                : `Found ${notes.length} notes on this page:\n\n${noteDetails}\n\n${paginationSummary}`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get an account note",
      description:
        "Fetch one saved Stockroom account note by the UUID returned from create_note or list_notes. Use list_notes to find available IDs. Cross-region KV updates may take up to a minute to become visible.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: getNoteOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ id }) => {
      const note = await readNote(`${NOTE_PREFIX}${id}`);
      if (note === null) {
        return toolError(
          `No note was found with ID ${id}. Check the ID or call list_notes to see available notes.`,
        );
      }

      return {
        content: [{ type: "text", text: `Note ${note.id}: ${note.content}` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Save a new Stockroom account note for a sales interaction or follow-up. The note content must be 1–2000 characters. Returns the new note's UUID and creation time; KV changes may take up to a minute to appear in other regions.",
      inputSchema: createNoteInput,
      outputSchema: getNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ content }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        content,
        createdAt: new Date().toISOString(),
      };

      await env.NOTES.put(`${NOTE_PREFIX}${note.id}`, JSON.stringify(note));
      mcpHandler.notify.resourcesChanged();

      return {
        content: [
          {
            type: "text",
            text: `Created note ${note.id}. Changes may take up to a minute to appear in other regions.`,
          },
        ],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one Stockroom account note by its UUID. Use list_notes or get_note to confirm the ID before deleting. KV deletion may take up to a minute to appear in other regions.",
      inputSchema: z.object({ id: noteIdSchema }),
      outputSchema: deleteNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ id }) => {
      const key = `${NOTE_PREFIX}${id}`;
      const note = await readNote(key);
      if (note === null) {
        return toolError(
          `No note was found with ID ${id}; nothing was deleted. Check the ID or call list_notes to see available notes.`,
        );
      }

      await env.NOTES.delete(key);
      mcpHandler.notify.resourcesChanged();
      const result = { id, deleted: true };

      return {
        content: [
          {
            type: "text",
            text: `Deleted note ${id}. Changes may take up to a minute to appear in other regions.`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  return server;
}

export const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, workerEnv, ctx) {
    return mcpHandler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
