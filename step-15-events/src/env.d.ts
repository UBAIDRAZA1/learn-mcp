declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL: string;
    MIGRATION_SECRET: string;
    USE_TEST_EMBEDDER?: string;
    DATABASE_URL?: string;
    CONNECTOR_DATABASE_URL?: string;
    ENTERPRISE_DATABASE_URL?: string;
    ENTERPRISE_CONNECTOR_DATABASE_URL?: string;
    HYPERDRIVE?: Hyperdrive;
    ENTERPRISE_HYPERDRIVE?: Hyperdrive;
    SETTINGS_KV: KVNamespace;
    AI: Ai;
  }
}

interface Env {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  MIGRATION_SECRET: string;
  USE_TEST_EMBEDDER?: string;
  DATABASE_URL?: string;
  CONNECTOR_DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
  ENTERPRISE_CONNECTOR_DATABASE_URL?: string;
  HYPERDRIVE?: Hyperdrive;
  ENTERPRISE_HYPERDRIVE?: Hyperdrive;
  SETTINGS_KV: KVNamespace;
  AI: Ai;
  DB: D1Database;
}
