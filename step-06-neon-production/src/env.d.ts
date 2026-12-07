declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL: string;
    MIGRATION_SECRET: string;
    DATABASE_URL?: string;
    CONNECTOR_DATABASE_URL?: string;
    HYPERDRIVE: Hyperdrive;
  }
}

interface Env {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  MIGRATION_SECRET: string;
  DATABASE_URL?: string;
  CONNECTOR_DATABASE_URL?: string;
  HYPERDRIVE: Hyperdrive;
  DB: D1Database;
}
