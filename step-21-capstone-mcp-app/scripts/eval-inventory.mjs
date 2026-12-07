import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const prompts = JSON.parse(
  await readFile(resolve(import.meta.dirname, "../evals/inventory-25.json"), "utf8"),
);
if (!Array.isArray(prompts) || prompts.length !== 25) {
  throw new Error(`Expected 25 prompts in evals/inventory-25.json, found ${prompts.length}.`);
}

const srcDir = resolve(import.meta.dirname, "../src");
const tools = new Set();
const widgets = new Set();

for (const file of (await readdir(srcDir)).filter((f) => f.endsWith(".ts"))) {
  const s = await readFile(resolve(srcDir, file), "utf8");
  for (const m of s.matchAll(/register(?:App)?Tool\(\s*(?:server,\s*)?"([^"]+)"/g)) {
    tools.add(m[1]);
  }
  for (const m of s.matchAll(/["'](ui:\/\/stockroom-inventory\/[^"']+\.html)["']/g)) {
    widgets.add(m[1]);
  }
}

for (const p of prompts) {
  if (!tools.has(p.expectedTool)) {
    throw new Error(`${p.id}: expectedTool '${p.expectedTool}' is not registered.`);
  }
  if (p.expectedWidget && !widgets.has(p.expectedWidget)) {
    throw new Error(`${p.id}: expectedWidget '${p.expectedWidget}' is not registered.`);
  }
}

const resultsPath = resolve(import.meta.dirname, "../evals/inventory-results.json");
await writeFile(
  resultsPath,
  `${JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      promptCount: prompts.length,
      registeredTools: tools.size,
      registeredWidgets: widgets.size,
      status: "configured",
    },
    null,
    2,
  )}\n`,
  "utf8",
);
console.log(
  `Checked ${prompts.length}/25 eval references against ${tools.size} tools and ${widgets.size} widgets. This does not replace live client evaluation.`,
);
