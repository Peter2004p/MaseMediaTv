import { createClient } from "@libsql/client/web";
import { TursoD1Adapter } from "./turso-d1-adapter.ts";

export type TursoRuntimeEnv = {
  // Optional during the transition: application routes receive a Turso-backed
  // D1-compatible facade from withRouteDatabase(), never a Cloudflare D1 binding.
  DB?: D1Database;
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
};

export type RouteDatabase = {
  db: D1Database;
  source: "turso";
  close: () => void;
};

/**
 * MaseNet uses Turso as its only application database.
 * There is deliberately no D1 fallback: missing credentials fail closed
 * rather than silently sending reads or writes to a different database.
 */
export function createRouteDatabase(
  env: TursoRuntimeEnv,
  clientFactory: typeof createClient = createClient
): RouteDatabase {
  const url = env.TURSO_URL?.trim() || "";
  const authToken = env.TURSO_AUTH_TOKEN?.trim() || "";
  if (!url || !authToken) {
    throw new Error("MaseNet database is not configured. Add TURSO_URL and TURSO_AUTH_TOKEN to the production Pages environment.");
  }
  const adapter = TursoD1Adapter.connect({ url, authToken }, clientFactory);
  return {
    db: adapter as unknown as D1Database,
    source: "turso",
    close: () => adapter.close()
  };
}

/** Request-scoped Turso client with guaranteed cleanup. */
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
