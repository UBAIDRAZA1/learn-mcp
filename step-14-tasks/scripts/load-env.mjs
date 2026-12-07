import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

function stripSurroundingQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export async function readDotDevVars() {
  const varsPath = fileURLToPath(new URL("../.dev.vars", import.meta.url));
  let content = "";
  try {
    content = await readFile(varsPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }

  const parsed = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    const value = stripSurroundingQuotes(line.slice(eqIndex + 1).trim());
    parsed[key] = value;
  }
  return parsed;
}

export async function loadEnvVar(name) {
  const vars = await readDotDevVars();
  const value = process.env[name] ?? vars[name];
  return value ? stripSurroundingQuotes(value.trim()) : "";
}

export async function loadDatabaseUrl(preferredVar = "DATABASE_URL") {
  const value = await loadEnvVar(preferredVar);
  if (!value) {
    throw new Error(
      `${preferredVar} is not set. Add it to .dev.vars or export ${preferredVar} before running database scripts.`,
    );
  }
  return value;
}
