import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        kvNamespaces: ["SETTINGS_KV"],
        d1Databases: ["DB"],
      },
    }),
  ],
  test: {
    include: ["test/**/*.test.ts"],
  },
});
