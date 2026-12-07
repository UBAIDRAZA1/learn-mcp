import pg from "pg";
import type { QueryExecutor, SqlRow } from "./sales-queries";

const { Client } = pg;

export type TenantRunner = <T>(
  fn: (tx: QueryExecutor) => Promise<T>,
) => Promise<T>;

export function resolvePostgresConnectionString(workerEnv: {
  HYPERDRIVE?: { connectionString?: string };
  CONNECTOR_DATABASE_URL?: string;
  DATABASE_URL?: string;
}): string {
  const connectionString =
    workerEnv.HYPERDRIVE?.connectionString ||
    workerEnv.CONNECTOR_DATABASE_URL ||
    workerEnv.DATABASE_URL;

  if (!connectionString) {
    throw new Error(
      "Database connection is not configured. Bind HYPERDRIVE or set CONNECTOR_DATABASE_URL / DATABASE_URL.",
    );
  }

  return connectionString;
}

/**
 * Runs every query for a single MCP tool call inside one transaction scoped to
 * the verified company (orgId). Setting app.tenant_id with is_local=true ensures
 * pooled Hyperdrive connections never carry a previous tenant across requests.
 */
export function createTenantRunner(
  connectionString: string,
  orgId: string,
): TenantRunner {
  return async function forTenant<T>(
    fn: (tx: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (!orgId) {
      throw new Error("Authenticated orgId is required before querying Postgres.");
    }

    const client = new Client({ connectionString });
    await client.connect();

    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

      const tx: QueryExecutor = {
        async query<R extends SqlRow = SqlRow>(
          statement: string,
          params: readonly unknown[] = [],
        ): Promise<R[]> {
          const result = await client.query(statement, [...params]);
          return result.rows as R[];
        },
      };

      const value = await fn(tx);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore rollback errors if the connection was already terminated.
      }
      throw error;
    } finally {
      await client.end().catch(() => {});
    }
  };
}
