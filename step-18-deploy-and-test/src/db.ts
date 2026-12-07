import pg from "pg";
import { runWithSpan } from "./observability.ts";
import type { QueryExecutor, SqlRow } from "./sales-queries";
import type { TenantContext } from "./tenant";

const { Client } = pg;

export type TenantRunner = <T>(
  fn: (tx: QueryExecutor) => Promise<T>,
) => Promise<T>;

export interface TenantDbBindings {
  HYPERDRIVE?: { connectionString?: string };
  ENTERPRISE_HYPERDRIVE?: { connectionString?: string };
  CONNECTOR_DATABASE_URL?: string;
  DATABASE_URL?: string;
  ENTERPRISE_CONNECTOR_DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

export function resolveConnectionStringForTenant(
  workerEnv: TenantDbBindings,
  ctx: Pick<TenantContext, "tier" | "databaseBinding">,
): string {
  if (ctx.tier === "enterprise" || ctx.databaseBinding === "ENTERPRISE_HYPERDRIVE") {
    const enterpriseUrl =
      workerEnv.ENTERPRISE_HYPERDRIVE?.connectionString ||
      workerEnv.ENTERPRISE_CONNECTOR_DATABASE_URL ||
      workerEnv.ENTERPRISE_DATABASE_URL;
    if (!enterpriseUrl) {
      // Fail closed: never route an enterprise tenant onto the shared database.
      throw new Error(
        `Dedicated database binding '${ctx.databaseBinding}' is not configured for enterprise tenant.`,
      );
    }
    return enterpriseUrl;
  }

  const sharedUrl =
    workerEnv.HYPERDRIVE?.connectionString ||
    workerEnv.CONNECTOR_DATABASE_URL ||
    workerEnv.DATABASE_URL;

  if (!sharedUrl) {
    throw new Error(
      "Shared database connection is not configured. Bind HYPERDRIVE or set CONNECTOR_DATABASE_URL / DATABASE_URL.",
    );
  }

  return sharedUrl;
}

/**
 * Runs every query for one tool/resource call inside a single Postgres
 * transaction scoped to ctx.orgId via set_config('app.tenant_id', $1, true).
 */
export function createTenantRunner(
  connectionString: string,
  orgId: string,
  tier: "shared" | "enterprise" = "shared",
): TenantRunner {
  return async function forTenant<T>(
    fn: (tx: QueryExecutor) => Promise<T>,
  ): Promise<T> {
    if (!orgId) {
      throw new Error("Authenticated orgId is required before querying Postgres.");
    }

    return runWithSpan(
      {
        spanName: "db.transaction",
        orgId,
        attributes: { tenantTier: tier, dbOperation: "rls_tx" },
        secretsToRedact: [connectionString],
      },
      async () => {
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
      },
    );
  };
}

/**
 * Tenant router: selects either the shared Hyperdrive pool or the enterprise
 * tenant's dedicated Hyperdrive pool based on TenantContext without exposing
 * tier or binding details to tools.
 */
export function createTenantRouter(workerEnv: TenantDbBindings) {
  return function runnerForTenant(ctx: TenantContext): TenantRunner {
    const connectionString = resolveConnectionStringForTenant(workerEnv, ctx);
    return createTenantRunner(connectionString, ctx.orgId, ctx.tier);
  };
}
