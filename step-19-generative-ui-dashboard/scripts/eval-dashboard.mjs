import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const PATH_PROMPTS = resolve(import.meta.dirname, "../evals/dashboard-20.json");
const PATH_OUT = resolve(import.meta.dirname, "../evals/dashboard-results.json");
const SRC_DIR = resolve(import.meta.dirname, "../src");

const prompts = JSON.parse(await readFile(PATH_PROMPTS, "utf8"));
if (!Array.isArray(prompts) || prompts.length !== 20) {
  throw new Error(`Expected 20 prompts in evals/dashboard-20.json, got ${prompts.length}.`);
}

const { readdir } = await import("node:fs/promises");
const files = (await readdir(SRC_DIR)).filter((f) => f.endsWith(".ts"));
const tools = new Set();
const widgets = new Set();

for (const file of files) {
  const s = await readFile(resolve(SRC_DIR, file), "utf8");
  for (const m of s.matchAll(/registerTool\(\s*"([^"]+)"/g)) tools.add(m[1]);
  for (const m of s.matchAll(/"(ui:\/\/stockroom\/[^"]+\.html)"/g)) widgets.add(m[1]);
}

for (const p of prompts) {
  if (!tools.has(p.expectedTool)) {
    throw new Error(`${p.id}: tool '${p.expectedTool}' is not registered.`);
  }
  if (p.expectedWidget && !widgets.has(p.expectedWidget)) {
    throw new Error(`${p.id}: widget '${p.expectedWidget}' is not registered.`);
  }
}

await writeFile(
  PATH_OUT,
  `${JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      promptCount: prompts.length,
      registeredTools: tools.size,
      registeredWidgets: widgets.size,
      status: "validated",
    },
    null,
    2,
  )}\n`,
  "utf8",
);

console.log(
  `Validated ${prompts.length}/20 generative UI dashboard intents against ${tools.size} tools and ${widgets.size} UI widgets.`,
);
