import { neon } from "@neondatabase/serverless";
import type { QueryExecutor, SqlRow } from "./sales-queries";

export function createNeonExecutor(databaseUrl: string | undefined): QueryExecutor {
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not configured. Set it as a Wrangler secret (or in .dev.vars for local dev).",
    );
  }

  // Use Neon's HTTP query function so each stateless Worker request executes
  // parameterized SQL over fetch without holding TCP connections across requests.
  const sql = neon(databaseUrl);

  return {
    async query<T extends SqlRow = SqlRow>(
      statement: string,
      params: readonly unknown[] = [],
    ): Promise<T[]> {
      const rows = await sql.query(statement, [...params]);
      return rows as T[];
    },
  };
}
