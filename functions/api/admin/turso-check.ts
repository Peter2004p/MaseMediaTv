import { createClient } from "@libsql/client/web";
import { json, requireAdmin, type Env } from "../auth/_shared";

type TursoEnv = Env & {
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
};

// Read-only connection check. This does not create tables or modify Turso data.
export const onRequestGet = async ({ request, env }: { request: Request; env: TursoEnv }) => {
  const gate = await requireAdmin(request, env);
  if (gate.response) return gate.response;

  const url = env.TURSO_URL?.trim();
  const authToken = env.TURSO_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    return json({
      ok: false,
      service: "turso",
      status: "not-configured",
      message: "Turso production credentials are not configured."
    }, 503);
  }

  const client = createClient({ url, authToken });
  try {
    const result = await client.execute("SELECT 1 AS ok");
    const connected = Number(result.rows[0]?.ok) === 1;
    return json({
      ok: connected,
      service: "turso",
      status: connected ? "connected" : "unexpected-result",
      checkedAt: new Date().toISOString(),
      operation: "read-only SELECT 1"
    }, connected ? 200 : 503);
  } catch {
    // Never return connection details, tokens, or raw provider errors.
    console.error("MaseNet Turso read-only connection check failed.");
    return json({
      ok: false,
      service: "turso",
      status: "connection-failed",
      message: "Turso could not be reached with the configured credentials."
    }, 503);
  } finally {
    client.close();
  }
};
