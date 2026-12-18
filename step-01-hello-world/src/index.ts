import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const GreetInput = z.object({
  name: z.string().min(1).describe("The name of the person to greet."),
});

const GreetOutput = z.object({
  greeting: z.string(),
});

const GetTimeInput = z.object({
  timezone: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional IANA timezone name, for example 'UTC', 'Asia/Karachi', or 'America/New_York'. Defaults to UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string(),
  iso: z.string(),
  formatted: z.string(),
});

function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  server.registerTool(
    "greet",
    {
      description:
        "Return a friendly greeting for a person by name. Use when the user asks to greet someone or wants a hello message.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Return the current date and time. Use when the user asks for the current time, optionally in a specific IANA timezone such as Asia/Karachi or America/New_York.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      try {
        const now = new Date();
        const formatted = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: tz,
        }).format(now);
        return {
          content: [{ type: "text", text: `${formatted} (${tz})` }],
          structuredContent: { timezone: tz, iso: now.toISOString(), formatted },
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid timezone "${tz}". Use an IANA timezone name like "UTC" or "Asia/Karachi".`,
            },
          ],
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request: Request, env: unknown, ctx: ExecutionContext) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
