import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const greetingOutput = z.object({ message: z.string() });
const timeOutput = z.object({
  timeZone: z.string(),
  isoTime: z.string(),
  localTime: z.string(),
});

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) {
      return false;
    }
    throw error;
  }
}

function createServer(): McpServer {
  const server = new McpServer({
    name: "stockroom-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description: "Return a friendly greeting for the supplied name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .describe("The name to include in the greeting."),
      }),
      outputSchema: greetingOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ name }) => {
      const result = { message: `Hello, ${name}!` };
      return {
        content: [{ type: "text", text: result.message }],
        structuredContent: result,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current time in an IANA time zone. Defaults to UTC when no time zone is supplied.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .refine(isValidTimeZone, "Must be a valid IANA time zone.")
          .optional()
          .describe("An IANA time zone such as America/New_York; defaults to UTC."),
      }),
      outputSchema: timeOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";
      const now = new Date();
      const result = {
        timeZone,
        isoTime: now.toISOString(),
        localTime: new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone,
        }).format(now),
      };
      return {
        content: [
          {
            type: "text",
            text: `Current time in ${result.timeZone}: ${result.localTime} (${result.isoTime}).`,
          },
        ],
        structuredContent: result,
      };
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
