import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readDotDevVars } from "./load-env.mjs";

const args = new Set(process.argv.slice(2));
const validateOnly = args.has("--validate-only");

const PROMPTS_PATH = resolve(import.meta.dirname, "../evals/prompts.json");
const RESULTS_PATH = resolve(import.meta.dirname, "../evals/results.json");
const SRC_DIR = resolve(import.meta.dirname, "../src");

async function discoverRegisteredCapabilities() {
  const { readdir } = await import("node:fs/promises");
  const files = (await readdir(SRC_DIR)).filter((f) => f.endsWith(".ts"));
  const tools = new Set();
  const widgets = new Set();

  for (const file of files) {
    const content = await readFile(resolve(SRC_DIR, file), "utf8");
    for (const match of content.matchAll(/registerTool\(\s*"([^"]+)"/g)) {
      tools.add(match[1]);
    }
    for (const match of content.matchAll(/"(ui:\/\/stockroom\/[^"]+\.html)"/g)) {
      widgets.add(match[1]);
    }
  }

  return { tools, widgets };
}

function matchArgs(expectedArgs, actualArgs) {
  if (!expectedArgs || Object.keys(expectedArgs).length === 0) return true;
  if (!actualArgs || typeof actualArgs !== "object") return false;
  for (const [key, expectedValue] of Object.entries(expectedArgs)) {
    const actualValue = actualArgs[key];
    if (actualValue === undefined) return false;
    if (typeof expectedValue === "string") {
      if (
        !String(actualValue)
          .toLowerCase()
          .includes(expectedValue.toLowerCase().slice(0, 12))
      ) {
        return false;
      }
    } else if (actualValue !== expectedValue) {
      return false;
    }
  }
  return true;
}

async function runSingleClaudeMcpEval({
  promptSpec,
  apiKey,
  mcpUrl,
  authToken,
  model,
}) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-04-04",
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      mcp_servers: [
        {
          type: "url",
          url: mcpUrl,
          name: "stockroom",
          ...(authToken ? { authorization_token: authToken } : {}),
        },
      ],
      messages: [
        {
          role: "user",
          content: promptSpec.prompt,
        },
      ],
    }),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    return {
      id: promptSpec.id,
      expectedTool: promptSpec.expectedTool,
      actualTool: null,
      toolMatch: false,
      argsMatch: false,
      status: "api_error",
      error: `${response.status}: ${payload?.error?.message ?? "Request failed"}`,
    };
  }

  const content = Array.isArray(payload.content) ? payload.content : [];
  const toolCalls = content.filter(
    (block) =>
      block &&
      (block.type === "mcp_tool_use" || block.type === "tool_use"),
  );
  const matchingCall = toolCalls.find(
    (block) => block.name === promptSpec.expectedTool,
  );
  const firstCall = matchingCall ?? toolCalls[0] ?? null;

  return {
    id: promptSpec.id,
    expectedTool: promptSpec.expectedTool,
    actualTool: firstCall?.name ?? null,
    toolMatch: firstCall?.name === promptSpec.expectedTool,
    argsMatch: matchArgs(promptSpec.expectedArgs, firstCall?.input),
    status: firstCall?.name === promptSpec.expectedTool ? "pass" : "fail",
  };
}

async function main() {
  const prompts = JSON.parse(await readFile(PROMPTS_PATH, "utf8"));
  if (!Array.isArray(prompts) || prompts.length !== 30) {
    throw new Error(
      `Expected exactly 30 eval prompts in evals/prompts.json, found ${Array.isArray(prompts) ? prompts.length : "non-array"}.`,
    );
  }

  const { tools, widgets } = await discoverRegisteredCapabilities();
  const validationErrors = [];
  const seenIds = new Set();

  for (const item of prompts) {
    if (!item.id || seenIds.has(item.id)) {
      validationErrors.push(`Duplicate or missing id: ${item.id}`);
    }
    seenIds.add(item.id);
    if (!tools.has(item.expectedTool)) {
      validationErrors.push(
        `${item.id}: expectedTool '${item.expectedTool}' is not registered in src/*.ts`,
      );
    }
    if (item.expectedWidget && !widgets.has(item.expectedWidget)) {
      validationErrors.push(
        `${item.id}: expectedWidget '${item.expectedWidget}' is not registered in src/*.ts`,
      );
    }
  }

  if (validationErrors.length > 0) {
    console.error("Eval manifest validation failed:");
    for (const err of validationErrors) console.error(` - ${err}`);
    process.exit(1);
  }

  console.log(
    `Validated ${prompts.length} eval prompts against ${tools.size} tools and ${widgets.size} UI widgets.`,
  );

  const envVars = await readDotDevVars().catch(() => ({}));
  const apiKey = process.env.ANTHROPIC_API_KEY || envVars.ANTHROPIC_API_KEY;
  const mcpUrl =
    process.env.EVAL_MCP_URL ||
    envVars.EVAL_MCP_URL ||
    "https://learn-mcp-step-18.ubaid-raza.workers.dev/mcp";
  const authToken = process.env.EVAL_AUTH_TOKEN || envVars.EVAL_AUTH_TOKEN;
  const model = process.env.EVAL_CLAUDE_MODEL || "claude-sonnet-4-20250514";

  if (validateOnly || !apiKey || apiKey.startsWith("replace-with")) {
    const mode = validateOnly ? "validate-only" : "manifest-validated (ANTHROPIC_API_KEY not configured)";
    const report = {
      generatedAt: new Date().toISOString(),
      mode,
      mcpUrl,
      promptCount: prompts.length,
      registeredToolsCount: tools.size,
      registeredWidgetsCount: widgets.size,
      results: prompts.map((p) => ({
        id: p.id,
        persona: p.persona,
        expectedTool: p.expectedTool,
        expectedWidget: p.expectedWidget,
        schemaValid: true,
        claudeApiRun: validateOnly ? "skipped (--validate-only)" : "pending (set ANTHROPIC_API_KEY in .dev.vars)",
      })),
    };
    await writeFile(RESULTS_PATH, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(
      `Eval manifest valid (${mode}). Wrote summary to evals/results.json.`,
    );
    return;
  }

  const results = [];
  for (const promptSpec of prompts) {
    const row = await runSingleClaudeMcpEval({
      promptSpec,
      apiKey,
      mcpUrl,
      authToken,
      model,
    });
    results.push(row);
    console.log(
      `${row.id.padEnd(8)} | expected=${row.expectedTool.padEnd(24)} | actual=${String(row.actualTool ?? "none").padEnd(24)} | ${row.status}`,
    );
  }

  const passed = results.filter((r) => r.status === "pass").length;
  const summary = {
    generatedAt: new Date().toISOString(),
    mode: "live-claude-api-mcp-connector",
    model,
    mcpUrl,
    total: results.length,
    passed,
    passRate: `${((passed / results.length) * 100).toFixed(1)}%`,
    results,
  };
  await writeFile(RESULTS_PATH, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(`\nClaude API MCP eval complete: ${passed}/${results.length} (${summary.passRate})`);
  if (passed < results.length) {
    process.exitCode = 1;
  }
}

await main();
