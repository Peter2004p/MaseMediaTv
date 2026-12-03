import { createClient } from "@libsql/client/web";
import { TursoD1Adapter } from "./turso-d1-adapter.ts";

export type TursoRuntimeEnv = {
  DB: D1Database;
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  TURSO_RUNTIME_ENABLED?: string;
  MASENET_TEST_TURSO_URL?: string;
  MASENET_TEST_TURSO_AUTH_TOKEN?: string;
  MASENET_TEST_TURSO_RUNTIME_ENABLED?: string;
};

export type RouteDatabase = {
  db: D1Database;
  source: "d1" | "turso";
  close: () => void;
};

/**
 * Selects a database for one request. D1 remains the default; Turso is used
 * only when the route's explicit opt-in flag is exactly "true".
 * The caller must invoke close() in finally, or use withRouteDatabase().
 */
export function createRouteDatabase(
  env: TursoRuntimeEnv,
  clientFactory: typeof createClient = createClient
): RouteDatabase {
  const useTestTurso = env.MASENET_TEST_TURSO_RUNTIME_ENABLED === "true";
  const useTurso = useTestTurso || env.TURSO_RUNTIME_ENABLED === "true";
  if (!useTurso) {
    return { db: env.DB, source: "d1", close: () => undefined };
  }
  const adapter = TursoD1Adapter.connect({
    url: (useTestTurso ? env.MASENET_TEST_TURSO_URL : env.TURSO_URL) || "",
    authToken: (useTestTurso ? env.MASENET_TEST_TURSO_AUTH_TOKEN : env.TURSO_AUTH_TOKEN) || ""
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
