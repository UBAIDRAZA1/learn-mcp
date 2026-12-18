import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function callRpc(method: string, params: Record<string, unknown> = {}) {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Math.random().toString(36).slice(2),
      method,
      params,
    }),
  });

  const text = await response.text();
  const dataLine = text.split("\n").find((line) => line.startsWith("data: "));
  const payload = JSON.parse(dataLine ? dataLine.slice(6) : text);
  return payload.result;
}

async function callTool(name: string, args: Record<string, unknown>) {
  return callRpc("tools/call", { name, arguments: args });
}

describe("learn-mcp-step-01", () => {
  it("lists greet and get_time with input and output schemas", async () => {
    const result = await callRpc("tools/list");
    const names = result.tools.map((tool: { name: string }) => tool.name);

    expect(names).toContain("greet");
    expect(names).toContain("get_time");

    const greet = result.tools.find((tool: { name: string }) => tool.name === "greet");
    expect(greet.inputSchema.required).toContain("name");
    expect(greet.outputSchema.required).toContain("greeting");
  });

  it("greet returns the requested name (20 concurrent, no cross-mixing)", async () => {
    const names = Array.from(
      { length: 20 },
      (_, i) => `Person-${String(i).padStart(2, "0")}`,
    );
    const results = await Promise.all(
      names.map((name) => callTool("greet", { name })),
    );

    results.forEach((result, i) => {
      const expected = names[i];
      const text = result.content[0].text as string;
      expect(text).toContain(expected);
      expect(result.structuredContent.greeting).toContain(expected);

      const others = names.filter((_, j) => j !== i);
      for (const other of others) {
        expect(text).not.toContain(other);
      }
    });
  });

  it("get_time returns the current time for a timezone", async () => {
    const result = await callTool("get_time", { timezone: "UTC" });
    expect(result.structuredContent.timezone).toBe("UTC");
    expect(result.structuredContent.iso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.content[0].text).toContain("UTC");
  });

  it("get_time rejects an invalid timezone", async () => {
    const result = await callTool("get_time", { timezone: "Not/A_Zone" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Invalid timezone");
  });
});
