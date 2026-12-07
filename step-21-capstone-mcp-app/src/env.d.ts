declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    REQUEST_STATE_SECRET?: string;
    BETTER_AUTH_URL: string;
    MIGRATION_SECRET: string;
    ENVIRONMENT?: string;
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
    USER_STATE: DurableObjectNamespace;
    PO_APPROVAL_WORKFLOW?: {
      create(options: { id: string; params: unknown }): Promise<{ id: string }>;
      get(id: string): Promise<{
        sendEvent(options: { type: string; payload: unknown }): Promise<void>;
      }>;
    };
  }
}

interface Env extends Cloudflare.Env {}
