declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL: string;
    MIGRATION_SECRET: string;
    DATABASE_URL: string;
  }
}

interface Env {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  MIGRATION_SECRET: string;
  DATABASE_URL: string;
  DB: D1Database;
}
