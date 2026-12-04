import { createClient } from "@libsql/client/web";

/**
 * A deliberately small D1-compatible facade for the application's existing
 * prepare/bind/all/first/run/batch call pattern.
 *
 * This module is opt-in: existing routes continue using env.DB (D1) until
 * each route is migrated and tested. Do not switch the production binding
 * merely by adding this adapter.
 */
type SqlValue = string | number | bigint | null | ArrayBuffer | Uint8Array;

function normalizeSqlValue(value: unknown): SqlValue {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof ArrayBuffer ||
    value instanceof Uint8Array
  ) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  throw new TypeError("Unsupported SQL binding value. Use null, string, number, bigint, boolean, ArrayBuffer, or Uint8Array.");
}

/**
 * libSQL's web client can expose SQLite BLOB columns as typed-array views,
 * while D1 exposes binary SQL values as ArrayBuffer. Normalize result rows
 * to the D1 shape without changing the represented byte range.
 */
function normalizeResultValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  return value;
}

function normalizeResultRow<T>(row: T): T {
  if (!row || typeof row !== "object" || row instanceof ArrayBuffer || ArrayBuffer.isView(row)) {
    return normalizeResultValue(row) as T;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
    normalized[key] = normalizeResultValue(value);
  }
  return normalized as T;
}

type D1LikeResult<T = unknown> = {
  success: true;
  results: T[];
  meta: {
    changes: number;
    last_row_id: number | null;
    duration: number;
    served_by: string;
    internal: Record<string, never>;
  };
};

type D1LikeRunResult = {
  success: true;
  meta: {
    changes: number;
    last_row_id: number | null;
    duration: number;
    served_by: string;
    internal: Record<string, never>;
  };
};

export type TursoDatabaseConfig = {
  url: string;
  authToken: string;
};

export class TursoPreparedStatement {
  private values: SqlValue[] = [];
  private readonly client: ReturnType<typeof createClient>;
  readonly sql: string;

  constructor(client: ReturnType<typeof createClient>, sql: string) {
    this.client = client;
    this.sql = sql;
  }

  bind(...values: unknown[]): TursoPreparedStatement {
    this.values = values.map(normalizeSqlValue);
    return this;
  }

  async all<T = Record<string, unknown>>(): Promise<D1LikeResult<T>> {
    const result = await this.client.execute({ sql: this.sql, args: this.values as never[] });
    return {
      success: true,
      results: result.rows.map(row => normalizeResultRow(row)) as unknown as T[],
      meta: {
        changes: result.rowsAffected,
        last_row_id: result.lastInsertRowid == null ? null : Number(result.lastInsertRowid),
        duration: 0,
        served_by: "turso",
        internal: {}
      }
    };
  }

  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const result = await this.client.execute({ sql: this.sql, args: this.values as never[] });
    const row = result.rows[0];
    if (!row) return null;
    if (columnName) return normalizeResultRow((row as unknown as Record<string, unknown>)[columnName]) as T ?? null;
    return normalizeResultRow(row) as unknown as T;
  }

  async run(): Promise<D1LikeRunResult> {
    const result = await this.client.execute({ sql: this.sql, args: this.values as never[] });
    return {
      success: true,
      meta: {
        changes: result.rowsAffected,
        last_row_id: result.lastInsertRowid == null ? null : Number(result.lastInsertRowid),
        duration: 0,
        served_by: "turso",
        internal: {}
      }
    };
  }

  getBatchStatement() {
    return { sql: this.sql, args: this.values as never[] };
  }
}

export class TursoD1Adapter {
  private readonly client: ReturnType<typeof createClient>;

  private constructor(client: ReturnType<typeof createClient>) {
    this.client = client;
  }

  static connect(config: TursoDatabaseConfig, clientFactory: typeof createClient = createClient): TursoD1Adapter {
    if (!config.url.trim() || !config.authToken.trim()) {
      throw new Error("Turso URL and authentication token are required.");
    }
    return new TursoD1Adapter(clientFactory({
      url: config.url.trim(),
      authToken: config.authToken.trim()
    }));
  }

  prepare(sql: string): TursoPreparedStatement {
    return new TursoPreparedStatement(this.client, sql);
  }

  async batch<T = unknown>(statements: TursoPreparedStatement[]): Promise<D1LikeResult<T>[]> {
    if (!statements.length) return [];
    const results = await this.client.batch(
      statements.map(statement => statement.getBatchStatement()),
      "write"
    );
    return results.map(result => ({
      success: true,
      results: result.rows.map(row => normalizeResultRow(row)) as unknown as T[],
      meta: {
        changes: result.rowsAffected,
        last_row_id: result.lastInsertRowid == null ? null : Number(result.lastInsertRowid),
        duration: 0,
        served_by: "turso",
        internal: {}
      }
    }));
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    if (!sql.trim()) return { count: 0, duration: 0 };
    // libsql execute accepts one statement here. D1's count is the number
    // of statements executed, not the number of rows affected.
    await this.client.execute(sql);
    return { count: 1, duration: 0 };
  }

  close(): void {
    this.client.close();
  }
}
