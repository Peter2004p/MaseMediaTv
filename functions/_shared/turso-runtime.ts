import { createClient } from "@libsql/client/web";
import { TursoD1Adapter } from "./turso-d1-adapter.ts";

export type TursoRuntimeEnv = {
  DB: D1Database;
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  TURSO_RUNTIME_ENABLED?: string;
};

export type RouteDatabase = {
  db: D1Database;
  source: "d1" | "turso";
  close: () => void;
};

/**
 * Selects a database for one request. D1 remains the default; the populated
 * production Turso database is used only when its dedicated application
 * runtime flag is exactly "true". Test-schema credentials and schema-only
 * switches are intentionally not part of this runtime selector.
 * The caller must invoke close() in finally, or use withRouteDatabase().
 */
export function createRouteDatabase(
  env: TursoRuntimeEnv,
  clientFactory: typeof createClient = createClient
): RouteDatabase {
  if (env.TURSO_RUNTIME_ENABLED !== "true") {
    return { db: env.DB, source: "d1", close: () => undefined };
  }
  const adapter = TursoD1Adapter.connect({
    url: env.TURSO_URL || "",
    authToken: env.TURSO_AUTH_TOKEN || ""
  }, clientFactory);
  return {
    db: adapter as unknown as D1Database,
    source: "turso",
    close: () => adapter.close()
  };
}

/**
 * Runs one route operation with a request-scoped database and guarantees
 * cleanup on both success and failure. Use this for all newly migrated routes.
 */
export async function withRouteDatabase<T>(
  env: TursoRuntimeEnv,
  operation: (database: RouteDatabase) => Promise<T>,
  clientFactory: typeof createClient = createClient
): Promise<T> {
  const selected = createRouteDatabase(env, clientFactory);
  try {
    return await operation(selected);
  } finally {
    selected.close();
  }
}
