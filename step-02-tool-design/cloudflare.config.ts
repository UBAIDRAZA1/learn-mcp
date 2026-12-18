import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "learn-mcp-step-02",
    compatibilityDate: "2026-12-18",
    entrypoint,
    env: {
      NOTES: bindings.kv({ id: "45cf91b8f60e42c087c393de3b8019ee" }),
    },
  },
});
