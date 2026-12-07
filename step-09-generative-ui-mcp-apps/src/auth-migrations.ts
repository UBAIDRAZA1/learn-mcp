import { getMigrations } from "better-auth/db/migration";
import type { BetterAuthOptions } from "better-auth/types";

export async function migrateAuthDatabase(options: BetterAuthOptions) {
  const migration = await getMigrations(options);
  await migration.runMigrations();

  return {
    created: migration.toBeCreated.map(({ table }) => table),
    added: migration.toBeAdded.map(({ table }) => table),
  };
}
