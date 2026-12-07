declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL: string;
    MIGRATION_SECRET: string;
  }
}

interface Env {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  MIGRATION_SECRET: string;
  NOTES: KVNamespace;
  DB: D1Database;
}
