import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function createBadServer() {
  const server = new McpServer({
    name: "bad-note-design",
    version: "0.1.0",
  });

  server.registerTool(
    "data",
    {
      inputSchema: z.object({
        thing: z.string().optional(),
      }),
    },
    async () => ({
      content: [{ type: "text" as const, text: "ok" }],
    }),
  );

  return server;
}
