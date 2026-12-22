import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-03",
    compatibilityDate: "2026-12-18",
    entrypoint,
    env: {
      NOTES: bindings.kv({ id: "4832639bceec42efb3cb915b9cc11863" }),
    },
  },
});
