import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function createBadNotesExampleServer(): McpServer {
  const server = new McpServer({
    name: "bad-notes-tool-example",
    version: "1.0.0",
  });

  server.registerTool(
    "do_stuff",
    {
      description: "Handles notes.",
      inputSchema: z.object({
        action: z.string().optional(),
        id: z.string().optional(),
        content: z.string().optional(),
      }),
    },
    async ({ action, id, content }) => {
      try {
        if (action === "create" && content) {
          return { content: [{ type: "text", text: "Done." }] };
        }
        if (action === "delete" && id) {
          return { content: [{ type: "text", text: "Done." }] };
        }
        throw new Error("Invalid note action.");
      } catch {
        return {
          content: [{ type: "text", text: "Something went wrong." }],
        };
      }
    },
  );

  return server;
}
