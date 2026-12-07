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
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    STRIPE_PRICE_ID_PRO?: string;
    STRIPE_PRICE_ID_TEAM?: string;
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
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_ID_PRO?: string;
  STRIPE_PRICE_ID_TEAM?: string;
}
