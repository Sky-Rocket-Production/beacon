import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MIGRATION_SQL = readFileSync(
  fileURLToPath(new URL("../migrations/0001_init.sql", import.meta.url)),
  "utf8",
);

function normalize(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

/** A small D1-shaped adapter over node:sqlite so worker SQL is tested against real SQLite. */
export function freshDb(): D1Database {
  const raw = new DatabaseSync(":memory:");
  raw.exec(MIGRATION_SQL);
  const statement = (sql: string, bound: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return statement(sql, values.map(normalize));
    },
    async first<T = unknown>(column?: string): Promise<T | null> {
      const row = raw.prepare(sql).get(...(bound as never[])) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (column !== undefined) return (row[column] ?? null) as T | null;
      return row as T;
    },
    async all<T = unknown>() {
      const results = raw.prepare(sql).all(...(bound as never[])) as T[];
      return {
        results,
        success: true,
        meta: { duration: 0, changes: 0, last_row_id: 0, served_by: "test", size_after: 0, rows_read: 0, rows_written: 0, changed_db: false },
      };
    },
    async run() {
      const info = raw.prepare(sql).run(...(bound as never[]));
      return {
        success: true,
        results: [],
        meta: {
          duration: 0,
          changes: Number(info.changes),
          last_row_id: Number(info.lastInsertRowid),
          served_by: "test",
          size_after: 0,
          rows_read: 0,
          rows_written: 0,
          changed_db: Number(info.changes) > 0,
        },
      };
    },
    async raw<T = unknown>() {
      const rows = raw.prepare(sql).all(...(bound as never[])) as Array<Record<string, unknown>>;
      return rows.map((row) => Object.values(row)) as T[];
    },
  });
  return {
    prepare: (sql: string) => statement(sql),
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(statements: object[]) {
      const results: unknown[] = [];
      for (const item of statements as { run: () => Promise<unknown> }[]) results.push(await item.run());
      return results;
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}
