import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const endpoint = "https://example.com/mcp";
const requestMetadata = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": {
    name: "step-01-tests",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function callTool(name: string, arguments_: Record<string, string>, id: number) {
  return exports.default.fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": name,
      "mcp-protocol-version": "2026-07-28",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: arguments_,
        _meta: requestMetadata,
      },
    }),
  });
}

describe("Step 01 MCP server", () => {
  it(
    "keeps concurrent greeting results isolated per request",
    async () => {
      const names = Array.from(
        { length: 20 },
        (_, index) => `Learner ${index}`,
      );
      const responses = await Promise.all(
        names.map((name, index) => callTool("greet", { name }, index + 1)),
      );

      const results = await Promise.all(
        responses.map(async (response) => {
          expect(response.status, await response.clone().text()).toBe(200);
          return response.json<{
            result: {
              content: Array<{ text: string }>;
              structuredContent: { message: string };
            };
          }>();
        }),
      );

      results.forEach((result, index) => {
        expect(result.result.structuredContent.message).toBe(
          `Hello, ${names[index]}!`,
        );
        expect(result.result.content[0]?.text).toBe(`Hello, ${names[index]}!`);
      });
    },
    20_000,
  );

  it("returns the current time in the requested time zone", async () => {
    const response = await callTool(
      "get_time",
      { timezone: "Asia/Karachi" },
      21,
    );

    expect(response.status, await response.clone().text()).toBe(200);
    const result = await response.json<{
      result: { structuredContent: { timeZone: string; isoTime: string } };
    }>();
    expect(result.result.structuredContent.timeZone).toBe("Asia/Karachi");
    expect(Number.isNaN(Date.parse(result.result.structuredContent.isoTime))).toBe(
      false,
    );
  });
});
